import type { AssistantMessage, ToolResultMessage } from "@pi-square/ai";
import type {
	RuntimeExecutionObservationEvent,
	RuntimeMessageEnvelope,
	RuntimeSessionExecutionObservation,
	RuntimeSessionExecutionObservationStream,
	SessionEvent,
} from "@pi-square/runtime-core";
import type { RuntimeToolResult } from "@pi-square/runtime-core/kernel";

type Listener = Parameters<RuntimeSessionExecutionObservationStream["subscribe"]>[0];

/** SDK 观察一次 Run 内的多次模型调用。只有提交的消息才能进入最终列表。 */
export class ExecutionObservations implements RuntimeSessionExecutionObservationStream {
	private readonly listeners = new Set<Listener>();
	private pending = Promise.resolve();
	private turnId?: string;
	private messages: RuntimeMessageEnvelope[] = [];
	private assistant?: AssistantMessage;
	private streaming = false;
	private results: ToolResultMessage[] = [];
	private readonly args = new Map<string, unknown>();

	subscribe(handler: Listener) {
		this.listeners.add(handler);
		return () => this.listeners.delete(handler);
	}

	close() {
		this.listeners.clear();
		this.reset();
	}

	private reset() {
		this.turnId = undefined;
		this.messages = [];
		this.assistant = undefined;
		this.streaming = false;
		this.results = [];
		this.args.clear();
	}

	private publish(observation: RuntimeSessionExecutionObservation) {
		const handlers = [...this.listeners];
		this.pending = this.pending.then(async () => {
			for (const handler of handlers) {
				if (!this.listeners.has(handler)) continue;
				try {
					await handler(observation);
				} catch {
					console.warn("Durable execution observer failed");
				}
			}
		});
	}

	observe(input: SessionEvent) {
		if (!this.listeners.size && !this.turnId) return;
		if (input.type === "conversation.turn.started") {
			this.reset();
			this.turnId = input.turnId;
		}
		const turnId = this.turnId;
		if (!turnId) return;
		const emit = (event: RuntimeExecutionObservationEvent) =>
			this.publish({ turnId, event, timestamp: input.timestamp });
		const endTurn = () => {
			if (this.assistant) emit({ type: "turn.end", message: this.assistant, toolResults: this.results });
			this.assistant = undefined;
			this.results = [];
		};
		// 同一 Run 中，工具后插入的用户输入属于下一轮，可能早于 model.request.started。
		if (
			this.assistant &&
			(input.type === "model.request.started" ||
				(input.type === "conversation.message.appended" && input.message.role === "user"))
		) {
			endTurn();
			emit({ type: "turn.start" });
		}
		if (input.channel === "assistant") {
			if (input.turnId !== turnId || !("partial" in input)) return;
			const message = { kind: "message" as const, message: input.partial };
			if (!this.streaming) emit({ type: "message.start", message });
			this.streaming = true;
			if (input.type !== "start") emit({ type: "message.update", message, assistantMessageEvent: input });
			return;
		}
		switch (input.type) {
			case "conversation.turn.started":
				emit({ type: "agent.start" });
				emit({ type: "turn.start" });
				break;
			case "conversation.message.appended": {
				const { message, messageId, entryId } = input;
				const envelope = { kind: "message" as const, message, messageId, entryId };
				this.messages.push(envelope);
				if (message.role !== "assistant" || !this.streaming) emit({ type: "message.start", message: envelope });
				if (message.role === "assistant") {
					this.streaming = false;
					this.assistant = message;
				} else if (message.role === "toolResult") this.results.push(message);
				emit({ type: "message.end", message: envelope });
				break;
			}
			case "tool.start":
				this.args.set(input.toolCallId, input.args);
				emit({ ...input, type: "tool.execution.start" });
				break;
			case "tool.phase":
				emit({ ...input, type: "tool.execution.phase" });
				break;
			case "tool.update":
				// 仅消费本包 tool.ts 从 RuntimeToolDefinition 转发的类型化结果。
				emit({
					...input,
					type: "tool.execution.update",
					args: this.args.get(input.toolCallId),
					partialResult: input.partialResult as RuntimeToolResult,
				});
				break;
			case "tool.end":
				this.args.delete(input.toolCallId);
				emit({ ...input, type: "tool.execution.end", result: input.result as RuntimeToolResult });
				break;
			case "conversation.turn.completed":
			case "conversation.turn.cancelled":
			case "conversation.turn.failed":
				endTurn();
				emit({ type: "agent.end", messages: this.messages });
				this.reset();
		}
	}
}
