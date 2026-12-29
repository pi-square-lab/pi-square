import {
	type ImHostBridge,
	type RpcSessionCapabilities,
	type RpcSessionInitialization,
	type RpcSessionProfile,
	type RpcSessionState,
	readCodingAgentRpcAgentMessages,
} from "@pi-square/coding-agent/rpc";
import { createCodingAgentSessionCapabilityHost } from "@pi-square/coding-agent/runtime";
import { RetryableCleanup, type RuntimeHostSession } from "@pi-square/runtime-core";
import { RpcSessionEventAdapter } from "./rpc-session-event-adapter.js";
import type { CliWorkerAssembly } from "./runtime-host/cli-session-assembly.js";

interface ActiveTurnCommand {
	readonly messageId?: string;
	readonly terminalDeliveries: Map<(event: unknown) => void, () => void>;
}

function unavailable(): never {
	throw new Error("Unsupported controlled CLI command");
}

/** 一次挂接只代理一个已授权的 Worker 会话，既不选择执行器，也不持有本地工具。 */
export class CliRpcSessionAdapter implements RpcSessionCapabilities {
	readonly turn: NonNullable<RpcSessionCapabilities["turn"]>;
	readonly state: NonNullable<RpcSessionCapabilities["state"]>;
	readonly session?: NonNullable<RpcSessionCapabilities["session"]>;
	private initialized = false;
	private detachIm?: () => void;
	private readonly activeTurnCommands: ActiveTurnCommand[] = [];
	private readonly source: RuntimeHostSession;
	private readonly listeners = new Map<(event: unknown) => void, () => void>();
	private readonly cleanup = new RetryableCleanup();

	constructor(
		readonly profile: RpcSessionProfile,
		assembly: CliWorkerAssembly,
		private readonly bindImBridge?: (bridge: ImHostBridge) => () => void,
	) {
		const { session } = assembly;
		this.turn = {
			prompt: (message, options) => this.runTurnCommand(message, options),
			steer: async () => unavailable(),
			followUp: async () => unavailable(),
			abort: () => session.abort("RPC abort"),
		};
		const im = profile.hostBridge === "required";
		this.state = {
			readState: async () => (profile.commands.includes("get_state") ? readRpcState(session) : unavailable()),
			readMessages: () => (im ? unavailable() : readCodingAgentRpcAgentMessages(session.readDocument())),
		};
		if (!im) {
			const view = createCodingAgentSessionCapabilityHost({ readSession: () => session });
			this.session = {
				newSession: async () => unavailable(),
				switchSession: async () => unavailable(),
				fork: async () => unavailable(),
				readForkMessages: unavailable,
				readLastAssistantText: () => view.readLastAssistantText(),
				setName: (name) => session.setName(name),
				readStats: () => view.readSessionStats(),
				exportHtml: async () => unavailable(),
			};
		}
		this.source = session;
		this.cleanup.add({ id: "im-bridge", cleanup: () => this.shutdown() });
		this.cleanup.add({
			id: "session-events",
			cleanup: () => {
				for (const [listener, unsubscribe] of this.listeners) {
					unsubscribe();
					this.listeners.delete(listener);
				}
			},
		});
		this.cleanup.add({ id: "cli-session-assembly", phase: 1, cleanup: () => assembly.dispose() });
	}

	async initialize(input: RpcSessionInitialization): Promise<void> {
		if (this.initialized) throw new Error(`RPC profile ${this.profile.id} is already initialized`);
		if (this.profile.hostBridge === "required") {
			if (!input.hostBridge) throw new Error(`RPC profile ${this.profile.id} requires a host bridge`);
			// 获批的固定附件经独立 Host 调度，不能在父进程注册通用文件工具。
			this.detachIm = this.bindImBridge?.(input.hostBridge);
		} else if (input.hostBridge) throw new Error("Controlled CLI does not support a host bridge");
		this.initialized = true;
	}

	subscribe(listener: (event: unknown) => void): () => void {
		const adapter = new RpcSessionEventAdapter();
		const deliver = (event: unknown) => listener(event);
		const unsubscribe = this.source.subscribe((event) => {
			for (const mapped of adapter.map(event)) {
				const activeTurn = this.activeTurnCommands[0];
				if (isAgentEndFrame(mapped) && activeTurn) {
					activeTurn.terminalDeliveries.set(deliver, () => {
						if (this.listeners.has(deliver)) listener(mapped);
					});
					continue;
				}
				listener(mapped);
			}
		});
		this.listeners.set(deliver, unsubscribe);
		return () => {
			if (this.listeners.delete(deliver)) unsubscribe();
		};
	}

	async shutdown(): Promise<void> {
		this.detachIm?.();
		this.detachIm = undefined;
	}

	async dispose(): Promise<void> {
		const message = "Failed to dispose RPC Runtime host";
		try {
			await this.cleanup.run(message);
		} catch (error) {
			throw new AggregateError(error instanceof AggregateError ? error.errors : [error], message);
		}
	}

	private async runTurnCommand(
		message: string,
		{ messageId, images, streamingBehavior }: Parameters<NonNullable<RpcSessionCapabilities["turn"]>["prompt"]>[1],
	): Promise<void> {
		const activeTurn: ActiveTurnCommand = { messageId, terminalDeliveries: new Map() };
		const concurrent =
			messageId !== undefined && this.activeTurnCommands.some((item) => item.messageId === messageId);
		this.activeTurnCommands.push(activeTurn);
		let result: Awaited<ReturnType<RuntimeHostSession["prompt"]>> | undefined;
		let rejection: { readonly error: unknown } | undefined;
		try {
			result = await this.source.prompt({
				text: message,
				...(messageId !== undefined && { messageId }),
				images,
				streamingBehavior,
			});
		} catch (error) {
			rejection = { error };
		} finally {
			const activeIndex = this.activeTurnCommands.indexOf(activeTurn);
			if (activeIndex >= 0) this.activeTurnCommands.splice(activeIndex, 1);
			for (const deliver of activeTurn.terminalDeliveries.values()) deliver();
		}
		if (activeTurn.terminalDeliveries.size > 0) return;
		// 已确认的收据只补一帧终态，不能重放正文或工具。同键并发等待共享原终态。
		if (messageId && this.listeners.size) {
			if (rejection && this.profile.hostBridge === "required" && !this.activeTurnCommands.length) {
				for (const listener of this.listeners.keys())
					listener({ type: "agent_end", messageId, status: "failed", rejected: true });
				return;
			}
			const status = result?.status;
			if (status === "completed" || status === "cancelled" || status === "failed") {
				if (!concurrent) {
					for (const listener of this.listeners.keys())
						listener({ type: "agent_end", messageId, status, replayed: true });
				}
				return;
			}
		}
		if (rejection) throw rejection.error;
		if (result?.status === "failed") throw new Error(result.error?.message ?? "Managed RPC turn failed");
	}
}

function readRpcState(session: RuntimeHostSession): RpcSessionState {
	const state = session.readState();
	const context = session.readCompactionState();
	const queueModes = session.readQueueModes();
	return {
		model: state.model,
		thinkingLevel: state.thinkingLevel,
		isStreaming: state.isStreaming,
		isCompacting: context.isCompacting,
		steeringMode: queueModes.steering,
		followUpMode: queueModes.followUp,
		sessionFile: session.sessionPath,
		sessionId: session.sessionId,
		sessionName: session.readName(),
		autoCompactionEnabled: context.autoCompactionEnabled,
		messageCount: state.messageCount,
		pendingMessageCount: session.readPendingMessageCount(),
	};
}

function isAgentEndFrame(event: unknown): boolean {
	return typeof event === "object" && event !== null && Reflect.get(event, "type") === "agent_end";
}
