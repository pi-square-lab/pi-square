import type { PrintSessionCapabilities } from "@pi-square/coding-agent/bootstrap";
import { projectCodingAgentRuntimeMessages } from "@pi-square/coding-agent/runtime";
import { RpcSessionEventAdapter } from "./rpc/rpc-session-event-adapter.js";
import type { CliWorkerAssembly } from "./rpc/runtime-host/cli-session-assembly.js";

/** Print 只消费 Worker 产生的事件和只读文档，不在控制进程加载扩展或重试。 */
export class CliPrintSessionAdapter implements PrintSessionCapabilities {
	constructor(private readonly assembly: Pick<CliWorkerAssembly, "session" | "dispose">) {}

	readHeader(): unknown {
		const identity = this.assembly.session.readDocument().identity;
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

	// Print 协议要求此生命周期；受管资源已在 Worker 准入时确定。
	async initializeExtensions(): Promise<void> {}

	subscribe(listener: (event: unknown) => void): () => void {
		const adapter = new RpcSessionEventAdapter();
		return this.assembly.session.subscribe((event) => {
			if (event.type === "conversation.message.appended" && event.message.role !== "assistant") {
				listener({ type: "message_start", message: event.message });
				listener({ type: "message_end", message: event.message });
			}
			for (const frame of adapter.map(event)) listener(frame);
		});
	}

	async prompt(message: string, options?: Parameters<PrintSessionCapabilities["prompt"]>[1]): Promise<void> {
		if (options?.images?.length) throw new Error("Managed print requires text input");
		const result = await this.assembly.session.prompt(message);
		if (result.status !== "completed") throw new Error(result.error?.message ?? `Managed print ${result.status}`);
	}

	readMessages(): ReturnType<PrintSessionCapabilities["readMessages"]> {
		return projectCodingAgentRuntimeMessages(this.assembly.session.readDocument());
	}

	dispose(): Promise<void> {
		return this.assembly.dispose();
	}
}
