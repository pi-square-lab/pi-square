import { createHash, randomUUID } from "node:crypto";
import type { RuntimeHostSessionAssembly, SessionEvent } from "@pi-square/runtime-core";
import type { RuntimeObservation, RuntimeTracer } from "@pi-square/runtime-telemetry";

interface TurnTrace {
	readonly id: string;
	readonly root: RuntimeObservation;
	readonly tools: Map<string, RuntimeObservation>;
	generation?: RuntimeObservation;
	modelCalls: number;
	toolCalls: number;
}

const interrupted = { metadata: { status: "interrupted" } } as const;

// Provider 的调用 ID 可能含有分隔符或任意文本，不把原值写入本机或远程跟踪。
function toolKey(callId: string) {
	return createHash("sha256").update(callId).digest("hex");
}

/** 旁听同一个 Worker 的实时端口。收据重提、历史预览和 UI 重订阅都不产生执行。 */
export function bindManagedSessionTrace(
	tracer: RuntimeTracer,
	assembly: RuntimeHostSessionAssembly,
	revisionId: string,
	connection: AbortSignal,
) {
	if (connection.aborted) return;
	const { sessionId, agentId } = assembly.lifecycle;
	const instanceId = randomUUID();
	let turn: TurnTrace | undefined;

	function finish(status: "completed" | "interrupted" | "failed", stopReason?: string) {
		if (!turn) return;
		const { generation, root, modelCalls, toolCalls, tools } = turn;
		turn = undefined;
		generation?.end(status === "failed" ? { level: "ERROR" } : interrupted);
		for (const tool of tools.values()) tool.end(interrupted);
		root.end({
			level: status === "failed" ? "ERROR" : "DEFAULT",
			metadata: { modelCalls, toolCalls, status, stopReason },
		});
	}

	function observe(event: SessionEvent) {
		if (connection.aborted || event.sessionId !== sessionId || event.channel === "assistant") return;
		if (event.type === "conversation.turn.started") {
			if (turn?.id === event.turnId) return;
			finish("interrupted");
			turn = {
				id: event.turnId,
				root: tracer.startObservation(
					"agent.run",
					{
						sessionId,
						metadata: { agentId, instanceId, revisionId, turnId: event.turnId },
					},
					{ type: "agent" },
				),
				tools: new Map(),
				modelCalls: 0,
				toolCalls: 0,
			};
			return;
		}
		if (!turn || ("turnId" in event && event.turnId !== turn.id)) return;
		switch (event.type) {
			case "model.request.started":
				// 无输出的限流可在同一轮重试，前一次请求并未产生已提交的助手消息。
				turn.generation?.end({ level: "ERROR" });
				turn.generation = turn.root.startObservation(
					"model.request",
					{
						metadata: { modelCallId: `${turn.id}:${event.modelCallIndex}` },
					},
					{ type: "generation" },
				);
				turn.modelCalls++;
				break;
			case "conversation.message.appended": {
				// 流式进度可合并或丢弃。只从已提交的模型回复提取身份和用量，不转发正文。
				if (event.message.role !== "assistant" || !turn.generation) return;
				const { api, model, provider, usage, stopReason } = event.message;
				const { input, output, cacheRead, cacheWrite, totalTokens, cost } = usage;
				turn.generation.end({
					level: stopReason === "error" ? "ERROR" : "DEFAULT",
					metadata: { api, provider, model, stopReason, ...(stopReason === "aborted" && interrupted.metadata) },
					usageDetails: { input, output, cacheRead, cacheWrite, totalTokens },
					costDetails: { ...cost },
				});
				turn.generation = undefined;
				break;
			}
			case "tool.start": {
				const toolCallId = toolKey(event.toolCallId);
				if (turn.tools.has(toolCallId)) return;
				turn.tools.set(
					toolCallId,
					turn.root.startObservation(
						"tool.execute",
						{
							metadata: { toolCallId, toolName: event.toolName },
						},
						{ type: "tool" },
					),
				);
				turn.toolCalls++;
				break;
			}
			case "tool.end": {
				const toolCallId = toolKey(event.toolCallId);
				turn.tools.get(toolCallId)?.end({
					level: event.isError ? "ERROR" : "DEFAULT",
					metadata: { isError: event.isError, durationMs: event.durationMs },
				});
				turn.tools.delete(toolCallId);
				break;
			}
			case "conversation.turn.completed":
				finish("completed", event.stopReason);
				break;
			case "conversation.turn.failed":
				finish("failed");
				break;
			case "conversation.turn.cancelled":
				finish("interrupted");
		}
	}
	const unsubscribe = assembly.corePorts.eventStream.subscribe(observe);
	connection.addEventListener(
		"abort",
		() => {
			unsubscribe();
			finish("interrupted");
		},
		{ once: true },
	);
}
