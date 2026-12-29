import type { PrintExtensionError, PrintSessionCapabilities } from "@pi-square/coding-agent/bootstrap";
import {
	type CodingAgentTurnExecutor,
	createCodingAgentRuntimeExtensionObservationAdapter,
	projectCodingAgentRuntimeMessages,
} from "@pi-square/coding-agent/runtime";
import {
	isCodingAgentMcpReloadStarted,
	readCodingAgentBackgroundTasksObservation,
	readCodingAgentMcpReloadFinished,
	readCodingAgentSubagentsObservation,
	readCodingAgentTodoObservation,
} from "@pi-square/coding-agent/session-extensions";
import type { RuntimeHostSession, RuntimeSessionExecutionObservation, SessionEvent } from "@pi-square/runtime-core";

import { RpcSessionEventAdapter } from "./rpc/rpc-session-event-adapter.js";

interface PrintSessionHost {
	readonly turnExecutor: Pick<CodingAgentTurnExecutor, "prompt">;
	readSession(): RuntimeHostSession;
	initializeExtensions(input: { readonly onError: (error: PrintExtensionError) => void }): Promise<void>;
	subscribe(listener: (event: SessionEvent) => void): () => void;
	subscribeExecutionObservations(
		listener: (observation: RuntimeSessionExecutionObservation) => Promise<void> | void,
	): () => void;
	subscribeRetryEvents(listener: (event: unknown) => void): () => void;
	dispose(): Promise<void>;
}

interface PrintSessionAdapterOptions {
	readonly sessionHost:
		| PrintSessionHost
		| (Pick<PrintSessionHost, "readSession" | "subscribe" | "dispose"> & { readonly turnExecutor?: never });
}

/** Runtime 到既有单次 Print 合同的产品宿主适配器。 */
export class CliPrintSessionAdapter implements PrintSessionCapabilities {
	constructor(private readonly options: PrintSessionAdapterOptions) {}

	readHeader(): unknown {
		const identity = this.readDocument().identity;
		return {
			type: "session",
			version: 3,
			id: identity.sessionId,
			timestamp: new Date(identity.createdAt).toISOString(),
			cwd: identity.cwd ?? process.cwd(),
			...(identity.parentSessionPath ? { parentSession: identity.parentSessionPath } : {}),
			...(identity.parentEntryId ? { parentEntryId: identity.parentEntryId } : {}),
		};
	}

	async initializeExtensions(onError: (error: PrintExtensionError) => void): Promise<void> {
		const { sessionHost } = this.options;
		if (sessionHost.turnExecutor) await sessionHost.initializeExtensions({ onError });
	}

	subscribe(listener: (event: unknown) => void): () => void {
		const { sessionHost } = this.options;
		if (!sessionHost.turnExecutor) {
			const adapter = new RpcSessionEventAdapter();
			return sessionHost.subscribe((event) => {
				if (event.type === "conversation.message.appended" && event.message.role !== "assistant") {
					listener({ type: "message_start", message: event.message });
					listener({ type: "message_end", message: event.message });
				}
				for (const frame of adapter.map(event)) listener(frame);
			});
		}
		const observationAdapter = createCodingAgentRuntimeExtensionObservationAdapter(async (event) => listener(event));
		const removeObservations = sessionHost.subscribeExecutionObservations((observation) =>
			observationAdapter.observe(observation),
		);
		const removeSessionEvents = sessionHost.subscribe((event) => {
			const mapped = mapSupplementalSessionEvent(event);
			if (mapped) listener(mapped);
		});
		const removeRetryEvents = sessionHost.subscribeRetryEvents(listener);
		return () => {
			removeRetryEvents();
			removeSessionEvents();
			removeObservations();
		};
	}

	async prompt(message: string, options?: Parameters<PrintSessionCapabilities["prompt"]>[1]): Promise<void> {
		const { sessionHost } = this.options;
		if (!sessionHost.turnExecutor) {
			if (options?.images?.length) throw new Error("Managed print requires text input");
			const result = await sessionHost.readSession().prompt(message);
			if (result.status !== "completed") throw new Error(result.error?.message ?? `Managed print ${result.status}`);
			return;
		}
		await sessionHost.turnExecutor.prompt(message, {
			images: options?.images,
			throwOnFailure: false,
		});
	}

	readMessages(): ReturnType<PrintSessionCapabilities["readMessages"]> {
		return projectCodingAgentRuntimeMessages(this.readDocument());
	}

	dispose(): Promise<void> {
		return this.options.sessionHost.dispose();
	}

	private readDocument() {
		return this.options.sessionHost.readSession().readDocument();
	}
}

export function mapSupplementalSessionEvent(event: SessionEvent): unknown | undefined {
	switch (event.type) {
		case "session.path_changed":
			return event.path
				? { type: "session_path_changed", from: event.previousPath, to: event.path, reason: event.reason }
				: undefined;
		case "compaction.start":
			return { type: "auto_compaction_start", reason: event.reason };
		case "compaction.end":
			return {
				type: "auto_compaction_end",
				result: undefined,
				aborted: false,
				willRetry: false,
				...(event.errorMessage ? { errorMessage: event.errorMessage } : {}),
			};
		case "session.extension": {
			if (isCodingAgentMcpReloadStarted(event)) return { type: "mcp_reload_start" };
			const mcpReload = readCodingAgentMcpReloadFinished(event);
			if (mcpReload) {
				return {
					type: "mcp_reload_end",
					changed: mcpReload.changed,
					...(mcpReload.errorMessage ? { errorMessage: mcpReload.errorMessage } : {}),
				};
			}
			const tasks = readCodingAgentBackgroundTasksObservation(event);
			if (tasks) return { type: "background_tasks_update", tasks };
			const agents = readCodingAgentSubagentsObservation(event);
			if (agents) return { type: "subagents_update", agents };
			const items = readCodingAgentTodoObservation(event);
			return items ? { type: "todo_update", items } : undefined;
		}
		default:
			return undefined;
	}
}
