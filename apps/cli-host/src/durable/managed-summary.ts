import {
	type AssistantMessage,
	getModelReasoningInfo,
	type SimpleStreamOptions,
	type StreamFunction,
	type UserMessage,
} from "@pi-square/ai";
import { estimateContextTokens, generateSummary } from "@pi-square/coding-agent/model-context";
import type { ContextSummaryStrategy } from "@pi-square/runtime-core/kernel";
import type { textModel } from "./text-binding.js";

/** 仅将产品生成的摘要任务放进用户帧。系统指令仍由 Host 按已批准的工作模式摘要核验。 */
export function managedSummary(
	model: ReturnType<typeof textModel>,
	instructions: string,
	dispatch: StreamFunction,
): ContextSummaryStrategy {
	return {
		async summarizeContext({ records, previousSummary, customInstructions, modelBinding }, signal) {
			signal.throwIfAborted();
			if (modelBinding?.model !== model) throw new Error("Unbound summary model");
			const messages = records.map(({ content, modelVisible }) => {
				if (modelVisible !== true) throw new Error("Hidden summary input");
				const text =
					typeof content === "string"
						? content
						: content
								.map((part) => {
									if (part.type !== "text") throw new Error("Expected text summary input");
									return part.text;
								})
								.join("");
				return { role: "user", content: text, timestamp: 0 } satisfies UserMessage;
			});
			if (!messages.some((m) => m.content.trim())) throw new Error("Empty summary input");
			let reply: Promise<AssistantMessage> | undefined;
			// generateSummary 的凭证参数只供默认流；这里必须注入私有传输，不解析或转发任何凭证。
			const summary = await generateSummary(
				messages,
				model,
				model.maxTokens,
				"",
				signal,
				customInstructions,
				previousSummary,
				{
					maxTransientRetries: 0,
					maxDegradedRetries: 0,
					stream(_, context, options) {
						// 输入超窗时产品会尝试降级候选；没有新的授权，禁止再次派发。
						if (reply || !context.systemPrompt || context.tools?.length)
							throw new Error("Unexpected summary request");
						const level = getModelReasoningInfo(model).lowestLevel;
						const request: SimpleStreamOptions = {
							signal: options?.signal,
							reasoning: level === "off" ? undefined : level,
						};
						const stream = dispatch(
							model,
							{
								systemPrompt: instructions,
								messages: [
									{ role: "user", content: context.systemPrompt, timestamp: Date.now() },
									...context.messages,
								],
							},
							request,
						);
						reply = stream.result();
						return stream;
					},
				},
			);
			const result = await reply;
			signal.throwIfAborted();
			if (
				result?.stopReason !== "stop" ||
				result.failure ||
				result.content.some((block) => block.type === "toolCall") ||
				!summary.trim() ||
				/<\/?(?:analysis|summary)>/i.test(summary)
			)
				throw new Error("Incomplete managed summary");
			return { summary, tokensBefore: estimateContextTokens(messages).tokens };
		},
	};
}
