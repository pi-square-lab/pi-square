import {
	type Api,
	type AssistantMessage,
	getModelReasoningPreset,
	type Model,
	type ThinkingContent,
} from "@pi-square/ai";
import { z } from "zod";

const level = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/);
export const projectReasoning = z
	.strictObject({
		levels: z.array(level).min(1).max(32),
		default: level,
	})
	.refine((p) => new Set(p.levels).size === p.levels.length && p.levels.includes(p.default));

export function reasoningPolicy(model: Model<Api>) {
	if (!model.reasoning) return;
	const policy = projectReasoning.parse(getModelReasoningPreset(model));
	if (model.api === "openai-completions-deepseek") {
		if (policy.levels.some((v) => v !== "high" && v !== "max" && v !== "off"))
			throw new Error("Invalid DeepSeek reasoning levels");
	} else if (model.api === "openai-completions") {
		const compat = model.compat;
		if (
			compat &&
			(("supportsReasoningEffort" in compat && compat.supportsReasoningEffort === false) ||
				("thinkingFormat" in compat && compat.thinkingFormat !== undefined && compat.thinkingFormat !== "openai"))
		)
			throw new Error("Unsupported reasoning format");
	} else if (model.api !== "openai-responses") throw new Error("Unsupported reasoning API");
	if (
		model.api !== "openai-responses" &&
		(model.provider === "mistral" ||
			model.baseUrl.includes("mistral.ai") ||
			(model.compat && "requiresThinkingAsText" in model.compat && model.compat.requiresThinkingAsText))
	)
		throw new Error("Unsupported reasoning replay");
	return policy;
}

// Responses 签名会被原适配器解码成一条输入项。限定为推理项，不能夹带消息、指令或调用。
const reasoningItem = z.strictObject({
	type: z.literal("reasoning"),
	id: z.string().min(1),
	summary: z.array(z.strictObject({ type: z.literal("summary_text"), text: z.string() })),
	encrypted_content: z.string().nullable().optional(),
	content: z.array(z.strictObject({ type: z.literal("reasoning_text"), text: z.string() })).optional(),
	status: z.enum(["completed", "incomplete", "in_progress"]).optional(),
});

const encryptedDetail = z.strictObject({
	type: z.literal("reasoning.encrypted"),
	id: z.string().min(1),
	data: z.string().min(1),
});

function sameToolTurn(model: Model<Api>, message: AssistantMessage) {
	// DeepSeek 的既有适配器按 openai-completions 记录原响应。跨模型时在通用转换器之前去掉思考，避免转成正文。
	const api = model.api === "openai-completions-deepseek" ? "openai-completions" : model.api;
	if (
		!model.reasoning ||
		message.model !== model.id ||
		message.provider !== model.provider ||
		message.api !== api ||
		message.stopReason !== "toolUse" ||
		!message.content.some((c) => c.type === "toolCall")
	)
		return false;
	return true;
}

export function replayableToolSignature(model: Model<Api>, message: AssistantMessage, id: string, signature: string) {
	if (!sameToolTurn(model, message) || model.api === "openai-responses" || typeof signature !== "string") return false;
	try {
		return encryptedDetail.safeParse(JSON.parse(signature)).data?.id === id;
	} catch {
		return false;
	}
}

export function replayableThought(model: Model<Api>, message: AssistantMessage, block: ThinkingContent) {
	if (!sameToolTurn(model, message)) return false;
	const api = message.api;
	const signature = block.thinkingSignature;
	if (typeof block.thinking !== "string" || !signature || typeof signature !== "string") return false;
	if (api === "openai-completions") return ["reasoning_content", "reasoning_text", "reasoning"].includes(signature);
	if (api !== "openai-responses") return false;
	try {
		return reasoningItem.safeParse(JSON.parse(signature)).success;
	} catch {
		return false;
	}
}
