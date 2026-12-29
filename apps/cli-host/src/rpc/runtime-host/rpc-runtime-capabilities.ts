import type { CodingAgentBootstrap } from "@pi-square/coding-agent/bootstrap";
import type { CodingAgentHtmlExportRuntime } from "@pi-square/coding-agent/export-html";
import {
	type ImHostBridge,
	RPC_FULL_SESSION_PROFILE,
	RPC_IM_SESSION_PROFILE,
	type RpcSessionCapabilities,
} from "@pi-square/coding-agent/rpc";
import { InitializationRollbackScope, RetryableCleanup } from "@pi-square/runtime-core";
import { CliRpcSessionAdapter } from "../rpc-session-adapter.js";
import {
	CLI_RUNTIME_HOST_STARTUP_FAILURE,
	type CliWorkerAssembly,
	rejectControlledCommand,
} from "./cli-session-assembly.js";

// 没有真实压缩状态和执行观察端口，不伪造 get_state，也不提供本机文件写入或跨族切换。
const controlledProfile = Object.freeze({
	...RPC_FULL_SESSION_PROFILE,
	commands: Object.freeze([
		"prompt",
		"abort",
		"get_messages",
		"get_last_assistant_text",
		"get_session_stats",
		"set_session_name",
	] as const),
});

const textProfile = Object.freeze({
	...controlledProfile,
	commands: Object.freeze([...controlledProfile.commands, "get_state"] as const),
});

const imTextProfile = Object.freeze({
	...RPC_IM_SESSION_PROFILE,
	commands: Object.freeze(["prompt", "abort", "get_state"] as const),
});

function unavailable(): never {
	throw new Error("Unsupported controlled CLI command");
}

export interface CreateRpcRuntimeCapabilitiesOptions {
	readonly bootstrap: CodingAgentBootstrap;
	readonly assembly: CliWorkerAssembly;
	readonly textState: boolean;

	readonly captureImBridge?: () => (bridge: ImHostBridge) => () => void;
	readonly backend: "rpc" | "im";
	readonly htmlExporter?: CodingAgentHtmlExportRuntime;
}

export async function createRpcRuntimeCapabilities(
	options: CreateRpcRuntimeCapabilitiesOptions,
): Promise<RpcSessionCapabilities> {
	const { assembly } = options;
	const rollback = new InitializationRollbackScope();
	const dismissAssemblyRollback = rollback.defer({
		id: "cli-session-assembly",
		rollback: () => assembly.dispose(),
	});
	try {
		const bindImBridge = options.captureImBridge?.();
		const adapter = new CliRpcSessionAdapter({
			profile: options.backend === "im" ? imTextProfile : options.textState ? textProfile : controlledProfile,
			textOnlyBridge: options.backend === "im",
			sessionHost: assembly.sessionHost,
			disposeSessionResources: false,
		});
		const dismissAdapterRollback = rollback.defer({ id: "rpc-adapter", rollback: () => adapter.dispose() });
		const capabilities = new CliRpcRuntimeHostCapabilities(adapter, assembly, bindImBridge);
		dismissAdapterRollback();
		dismissAssemblyRollback();
		rollback.commit();
		return capabilities;
	} catch (error) {
		return rollback.rollback(error, CLI_RUNTIME_HOST_STARTUP_FAILURE);
	}
}

class CliRpcRuntimeHostCapabilities implements RpcSessionCapabilities {
	readonly profile;
	readonly turn;
	readonly state;
	readonly session;

	private readonly cleanup = new RetryableCleanup();
	private detachIm?: () => void;

	constructor(
		private readonly adapter: CliRpcSessionAdapter,
		private readonly assembly: CliWorkerAssembly,

		private readonly bindImBridge?: (bridge: ImHostBridge) => () => void,
	) {
		this.profile = adapter.profile;

		this.turn = { ...adapter.turn, steer: async () => unavailable(), followUp: async () => unavailable() };
		this.state =
			adapter.profile !== controlledProfile
				? adapter.state
				: { ...adapter.state, readState: async () => unavailable() };
		this.session = {
			...adapter.session,
			newSession: rejectControlledCommand,
			switchSession: rejectControlledCommand,
			fork: rejectControlledCommand,
			readForkMessages: unavailable,
			exportHtml: async () => unavailable(),
		};

		this.cleanup.add({ id: "rpc-adapter", phase: 0, cleanup: () => this.adapter.dispose() });
		this.cleanup.add({ id: "cli-session-assembly", phase: 1, cleanup: () => this.assembly.dispose() });
	}

	async initialize(input: Parameters<RpcSessionCapabilities["initialize"]>[0]): Promise<void> {
		if (input.hostBridge && this.profile !== imTextProfile)
			throw new Error("Controlled CLI does not support a host bridge");

		await this.adapter.initialize(input);
		if (this.bindImBridge) {
			if (this.profile !== imTextProfile || !input.hostBridge) throw new Error("Expected bound IM Worker");
			this.detachIm = this.bindImBridge(input.hostBridge);
		}
	}

	subscribe(listener: (event: unknown) => void): () => void {
		return this.adapter.subscribe(listener);
	}

	async shutdown(): Promise<void> {
		this.detachIm?.();

		await this.adapter.shutdown();
	}

	async dispose(): Promise<void> {
		this.detachIm?.();
		try {
			await this.cleanup.run("Failed to dispose RPC Runtime host");
		} catch (error) {
			throw new AggregateError(
				error instanceof AggregateError ? error.errors : [error],
				"Failed to dispose RPC Runtime host",
			);
		}
	}
}
