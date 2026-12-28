import {
	CODING_AGENT_BACKGROUND_TASKS_READ,
	CODING_AGENT_GOAL_STATE_READ,
	CODING_AGENT_PLAN_MODE_STATE_READ,
	CODING_AGENT_SUBAGENTS_READ,
} from "@tengen/coding-agent/session-extensions";
import type { RuntimeHost } from "@tengen/runtime-core";
import { type ConversationDocument, iterateConversationHistory } from "@tengen/runtime-core/conversation";
import { BROWSER_CAPTURE_CONTEXT } from "../../shared/browser-capture.js";
import { mainT } from "../i18n/index.js";

// 摘录是供用户编辑的引文，不是模型上下文。带旧式资源引用的行不转成新会话的附件或指令。
function excerptText(text: string) {
	return text
		.split(/\r?\n/)
		.filter((line) => !/(?:^|\s)@(?:skill:|mcp:|"?(?:\/|[a-z]:[\\/]|\\\\))|^\s*\/(?:skill|scene):/i.test(line))
		.join("\n")
		.trim();
}

export function conversationExcerpt(document: ConversationDocument): string | undefined {
	const lines: string[] = [];
	// 旧式标记写在用户消息之前；倒读时等看到上一条消息，才能确认当前用户行可用。
	let pendingUser: string | undefined;
	for (const { source, row } of iterateConversationHistory(document, "descending")) {
		if (
			row.type === "prompt_ref_marker" ||
			(row.type === "prompt_attachments_marker" && row.attachments.length > 0) ||
			(row.type === "custom_marker" &&
				["skill_expansion", "settings_assist_instruction", BROWSER_CAPTURE_CONTEXT].includes(row.customType))
		) {
			pendingUser = undefined;
			continue;
		}
		if (row.type !== "message") continue;
		const message = row.message;
		if (message.role !== "user" && message.role !== "assistant") continue;
		if (pendingUser) {
			lines.push(pendingUser);
			pendingUser = undefined;
			if (lines.length === 6) break;
		}
		// 拒绝记录也可投影为用户气泡。只接受原消息节点，不拆出带图输入的文字部分。
		if (source.type !== "message" || row.attachments?.length) continue;
		if (
			message.role === "user" &&
			typeof message.content !== "string" &&
			message.content.some((part) => part.type !== "text")
		)
			continue;
		if (message.role === "assistant" && (message.stopReason === "error" || message.stopReason === "aborted"))
			continue;
		const text = excerptText(
			typeof message.content === "string"
				? message.content
				: message.content
						.filter((part) => part.type === "text")
						.map((part) => part.text)
						.join("\n"),
		);
		if (!text) continue;
		const speaker = mainT(message.role === "user" ? "runtime.handoffUser" : "runtime.handoffAssistant");
		const body =
			text.length > 2000
				? `${text.slice(0, 2000).replace(/[\uD800-\uDBFF]$/, "")}${mainT("runtime.handoffTruncated")}`
				: text;
		const line = `${speaker} ${body}`;
		if (message.role === "user") pendingUser = line;
		else lines.push(line);
		if (lines.length === 6) break;
	}
	if (pendingUser) lines.push(pendingUser);
	if (!lines.length) return;
	return `${mainT("runtime.handoffHeading")}\n\n${lines.reverse().join("\n\n")}\n\n`;
}

/** 仅用于本机旧写者；这些同步只读端点不经 Worker，也不会恢复或停止任务。 */
export function checkHandoffIdle(runtime: RuntimeHost, id: string, path: string) {
	if (
		runtime.getActiveTurnId(id) ||
		runtime.getState(id).isStreaming ||
		runtime.readSessionCompactionState(id).isCompacting ||
		runtime.getQueueState(id).entries.length ||
		runtime.getRunningSessionPaths().includes(path) ||
		(runtime.hasSessionExtension(id, CODING_AGENT_GOAL_STATE_READ) &&
			runtime.invokeSessionExtensionSync(id, CODING_AGENT_GOAL_STATE_READ, undefined)?.status === "active") ||
		(runtime.hasSessionExtension(id, CODING_AGENT_PLAN_MODE_STATE_READ) &&
			runtime.invokeSessionExtensionSync(id, CODING_AGENT_PLAN_MODE_STATE_READ, undefined).plan?.status ===
				"pending-review") ||
		(runtime.hasSessionExtension(id, CODING_AGENT_BACKGROUND_TASKS_READ) &&
			runtime
				.invokeSessionExtensionSync(id, CODING_AGENT_BACKGROUND_TASKS_READ, undefined)
				.some((task) => task.status === "running" || task.status === "unconfirmed")) ||
		(runtime.hasSessionExtension(id, CODING_AGENT_SUBAGENTS_READ) &&
			runtime
				.invokeSessionExtensionSync(id, CODING_AGENT_SUBAGENTS_READ, undefined)
				.some((task) => task.queuedCount || ["queued", "pending", "running"].includes(task.status)))
	)
		throw new Error(mainT("runtime.handoffUnavailable"));
}
