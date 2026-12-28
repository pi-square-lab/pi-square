import type { CodingAgentBootstrap } from "@tengen/coding-agent/bootstrap";
import type { CodingAgentHtmlExportRuntime } from "@tengen/coding-agent/export-html";
import { createHostBashExecutor } from "@tengen/coding-agent/host-services";
import {
	CodingAgentRpcBashCapability,
	type ImHostBridge,
	RPC_FULL_SESSION_PROFILE,
	RPC_IM_SESSION_PROFILE,
	type RpcSessionCapabilities,
} from "@tengen/coding-agent/rpc";
import { InitializationRollbackScope, RetryableCleanup } from "@tengen/runtime-core";
import { CliRpcSessionAdapter, createImRpcSessionAdapter } from "../rpc-session-adapter.js";
import {
	CLI_RUNTIME_HOST_STARTUP_FAILURE,
	type CliSessionAssembly,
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

const imTextProfile = Object.freeze({
	...RPC_IM_SESSION_PROFILE,
	commands: Object.freeze(["prompt", "abort", "get_state"] as const),
});

function unavailable(): never {
	throw new Error("Unsupported controlled CLI command");
}

export interface CreateRpcRuntimeCapabilitiesOptions {
	readonly bootstrap: CodingAgentBootstrap;
	readonly assembly: CliSessionAssembly | CliWorkerAssembly;
	readonly controlled?: boolean;
	readonly captureImBridge?: () => (bridge: ImHostBridge) => () => void;
	readonly backend: "rpc" | "im";
	readonly htmlExporter?: CodingAgentHtmlExportRuntime;
}

export async function createRpcRuntimeCapabilities(
	options: CreateRpcRuntimeCapabilitiesOptions,
): Promise<RpcSessionCapabilities> {
	const { assembly, bootstrap } = options;
	const rollback = new InitializationRollbackScope();
	const dismissAssemblyRollback = rollback.defer({
		id: "cli-session-assembly",
		rollback: () => assembly.dispose(),
	});
	try {
		const bindImBridge = options.captureImBridge?.();
		const controlled = options.controlled || assembly.worker;
		const bash = controlled
			? undefined
			: new CodingAgentRpcBashCapability({
					executor: createHostBashExecutor(),
					readWorkingDirectory: () => assembly.sessionHost.readSession().readWorkingDirectory(),
					readContextDeliveryController: () => {
						const session = assembly.sessionHost.readSession();
						return { deliver: (records, mode) => session.deliverContext(records, mode) };
					},
					readShellCommandPrefix: () => bootstrap.settingsManager.getShellCommandPrefix(),
				});
		const adapter = assembly.worker
			? new CliRpcSessionAdapter({
					profile: options.backend === "im" ? imTextProfile : controlledProfile,
					textOnlyBridge: options.backend === "im",
					sessionHost: assembly.sessionHost,
					disposeSessionResources: false,
				})
			: options.backend === "im" && !controlled
				? createImRpcSessionAdapter({
						sessionHost: assembly.sessionHost,
						runtime: assembly.runtime,
						resourceLoader: bootstrap.resourceLoader,
						htmlExporter: options.htmlExporter,
						extensionCommandHost: assembly.extensionSessionHost,
						disposeSessionResources: false,
					})
				: new CliRpcSessionAdapter({
						profile:
							options.backend === "im"
								? imTextProfile
								: controlled
									? controlledProfile
									: RPC_FULL_SESSION_PROFILE,
						textOnlyBridge: options.backend === "im" && controlled,
						sessionHost: assembly.sessionHost,
						runtime: assembly.runtime,
						resourceLoader: bootstrap.resourceLoader,
						htmlExporter: options.htmlExporter,
						retryController: assembly.sessionHost.retryController,
						turnExecutor: assembly.sessionHost.turnExecutor,
						disposeSessionResources: false,
						bash,
						readAvailableModels: async () =>
							(await bootstrap.modelRegistry.getAvailable()).map((model) => ({
								...model,
								remote: bootstrap.modelRegistry.isRemote(model),
							})),
						extensionCommandHost: assembly.extensionSessionHost,
					});
		const dismissAdapterRollback = rollback.defer({ id: "rpc-adapter", rollback: () => adapter.dispose() });
		const capabilities = new CliRpcRuntimeHostCapabilities(adapter, assembly, controlled, bindImBridge);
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
	readonly model;
	readonly queue;
	readonly context;
	readonly memory;
	readonly retry;
	readonly bash;
	readonly session;
	readonly commands;
	private readonly cleanup = new RetryableCleanup();
	private detachIm?: () => void;

	constructor(
		private readonly adapter: CliRpcSessionAdapter,
		private readonly assembly: CliSessionAssembly | CliWorkerAssembly,
		private readonly controlled: boolean,
		private readonly bindImBridge?: (bridge: ImHostBridge) => () => void,
	) {
		this.profile = adapter.profile;
		if (controlled) {
			this.turn = { ...adapter.turn, steer: async () => unavailable(), followUp: async () => unavailable() };
			this.state =
				adapter.profile === imTextProfile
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
		} else {
			this.turn = adapter.turn;
			this.state = adapter.state;
			this.session = adapter.session;
			this.model = adapter.model;
			this.queue = adapter.queue;
			this.context = adapter.context;
			this.memory = adapter.memory;
			this.retry = adapter.retry;
			this.bash = adapter.bash;
			this.commands = adapter.commands;
		}
		this.cleanup.add({ id: "rpc-adapter", phase: 0, cleanup: () => this.adapter.dispose() });
		this.cleanup.add({ id: "cli-session-assembly", phase: 1, cleanup: () => this.assembly.dispose() });
	}

	async initialize(input: Parameters<RpcSessionCapabilities["initialize"]>[0]): Promise<void> {
		if (this.controlled && input.hostBridge && this.profile !== imTextProfile)
			throw new Error("Controlled CLI does not support a host bridge");
		if (!this.assembly.worker)
			await this.assembly.sessionHost.initializeExtensions({
				uiContext: input.uiContext,
				shutdownHandler: input.onShutdownRequested,
				onError: input.onExtensionError,
			});
		await this.adapter.initialize(input);
		if (this.bindImBridge) {
			if (!this.assembly.worker || this.profile !== imTextProfile || !input.hostBridge)
				throw new Error("Expected bound IM Worker");
			this.detachIm = this.bindImBridge(input.hostBridge);
		}
	}

	subscribe(listener: (event: unknown) => void): () => void {
		const removeAdapter = this.adapter.subscribe(listener);
		if (this.assembly.worker) return removeAdapter;
		const removeRetry = this.assembly.sessionHost.subscribeRetryEvents(listener);
		return () => {
			removeRetry();
			removeAdapter();
		};
	}

	async shutdown(): Promise<void> {
		this.detachIm?.();
		if (!this.assembly.worker) await this.assembly.sessionHost.shutdownExtensions();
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
