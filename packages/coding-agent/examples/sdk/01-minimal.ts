import { type CreateCodingAgentSessionOptions, createCodingAgentSession } from "@pi-square/coding-agent/sdk";

/** 由宿主提供本次会话绑定、输入和稳定的交付键。 */
export async function runPrompt(
	options: CreateCodingAgentSessionOptions,
	text: string,
	messageId: string,
	onText: (delta: string) => void,
) {
	const { session } = await createCodingAgentSession(options);
	try {
		session.subscribe((event) => {
			if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
				onText(event.assistantMessageEvent.delta);
			}
		});
		await session.prompt(text, { messageId });
		// 重提可能没有新事件。最近回复是会话快照，不是这个交付键的专属回执。
		return { sessionId: session.sessionId, lastAssistantText: session.getLastAssistantText() };
	} finally {
		await session.close();
	}
}
