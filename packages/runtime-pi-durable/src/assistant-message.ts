import type { AssistantMessage as PiMessage } from "@earendil-works/pi-ai";
import { AI_ERROR_CODES, type AssistantMessage } from "@pi-square/ai/protocol";

export function assistantMessage(value: PiMessage): AssistantMessage {
	const { stopReason, content, usage, model, api, provider, timestamp } = value;
	if (stopReason === "pending" || stopReason === "deferred") throw new Error("Incomplete Durable assistant entry");
	const message: AssistantMessage = { role: "assistant", stopReason, content, usage, model, api, provider, timestamp };
	const details = value.diagnostics?.find((d) => d.type === "pi-square.failure")?.details;
	const code = Object.values(AI_ERROR_CODES).find((c) => c === details?.code);
	if (code) {
		message.failure = { code, message: code, retryable: details?.retryable === true };
		message.errorMessage = code;
	}
	return message;
}
