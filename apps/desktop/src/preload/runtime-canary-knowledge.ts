import { contextBridge } from "electron";
import { CANARY_KNOWLEDGE_ARGUMENT } from "../shared/runtime-canary-knowledge.js";
import type { DesktopApi } from "./api.js";

// 订阅与客户端相同的通知。观察器只返回本页已收事件的副本，不向页面传递句柄、回调或原始载荷。
export function observeCanaryKnowledge(
	knowledge: Pick<DesktopApi["knowledge"], "onProcessingChanged" | "onStatusesChanged">,
) {
	if (!process.argv.includes(CANARY_KNOWLEDGE_ARGUMENT + location.origin)) return;
	const events: Array<{ type: "processing"; value: boolean } | { type: "statuses" }> = [];
	let invalid = false;
	const offProcessing = knowledge.onProcessingChanged((value) => {
		if (typeof value !== "boolean" || events.length >= 256) invalid = true;
		else events.push({ type: "processing", value });
	});
	const offStatuses = knowledge.onStatusesChanged(() => {
		if (events.length >= 256) invalid = true;
		else events.push({ type: "statuses" });
	});
	window.addEventListener(
		"pagehide",
		() => {
			offProcessing();
			offStatuses();
		},
		{ once: true },
	);
	contextBridge.exposeInMainWorld("__runtimeCanaryKnowledgeAudit", () => {
		if (invalid) throw new Error("Invalid or overflowing Canary notification stream");
		return events.map((event) => ({ ...event }));
	});
}
