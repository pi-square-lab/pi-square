import { type CreateCodingAgentSessionOptions, createCodingAgentHost } from "@pi-square/coding-agent/sdk";

/** 只观察宿主已授权的工具，不把参数和执行结果转发到日志。 */
export async function observeTools(
	options: CreateCodingAgentSessionOptions,
	text: string,
	messageId: string,
	report: (callId: string, name: string, phase: "started" | "completed" | "failed") => void,
) {
	const host = createCodingAgentHost();
	try {
		const { session } = await host.createSession(options);
		session.subscribe((event) => {
			if (event.type === "tool_execution_start") {
				report(event.toolCallId, event.toolName, "started");
			} else if (event.type === "tool_execution_end") {
				report(event.toolCallId, event.toolName, event.isError ? "failed" : "completed");
			}
		});
		await session.prompt(text, { messageId });
	} finally {
		// Host 拥有它创建的会话；创建或提交失败也要等待清理。
		await host.close();
	}
}
