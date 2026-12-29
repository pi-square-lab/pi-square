import type { AssistantMessage } from "@pi-square/ai";

/** Public Team history may contain text and tool calls, never private reasoning. */
export function publicAssistantMessage(message: AssistantMessage): AssistantMessage {
	const { failure, ...visible } = message;
	const content = message.content
		.filter(isPublicAssistantPart)
		.map((part) => (part.type === "text" ? { type: part.type, text: part.text } : publicToolCall(part)));
	if (!failure) return { ...visible, content };
	const {
		url: _url,
		responseHeaders: _headers,
		responseBodyPreview: _body,
		responseValidation: _validation,
		...diagnostic
	} = failure;
	return { ...visible, content, failure: diagnostic };
}

export function publicToolCall({
	type,
	id,
	name,
	arguments: args,
}: Extract<AssistantMessage["content"][number], { type: "toolCall" }>) {
	return { type, id, name, arguments: args };
}

export function isPublicAssistantPart(
	part: AssistantMessage["content"][number],
): part is Extract<AssistantMessage["content"][number], { type: "text" | "toolCall" }> {
	return part.type === "text" || part.type === "toolCall";
}
