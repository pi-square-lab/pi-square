import { createAssistantMessage } from "@pi-square/ai";
import { type HistoryEntry, type PromptRequest, RuntimeHost } from "@pi-square/runtime-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DesktopRuntimeHost } from "./desktop-runtime-host.js";

afterEach(() => {
	vi.restoreAllMocks();
});

function decorated(request: PromptRequest): PromptRequest {
	return { ...request, context: [{ type: "decorated", content: "x", modelVisible: true }] };
}

describe("DesktopRuntimeHost", () => {
	it("目标起始的完整历史保留助手回答，截断或孤立工具结果仍等待用户起点", async () => {
		const host = new DesktopRuntimeHost({ decoratePromptRequest: async (_id, request) => request });
		const answer: HistoryEntry = {
			type: "message",
			message: {
				...createAssistantMessage({ api: "openai-responses", provider: "local", model: "test" }),
				content: [{ type: "text", text: "finished" }],
			},
		};
		const user: HistoryEntry = { type: "message", message: { role: "user", content: "next", timestamp: 1 } };
		const result: HistoryEntry = {
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: "call",
				toolName: "read",
				content: [],
				isError: false,
				timestamp: 1,
			},
		};
		const read = vi.spyOn(host, "readDesktopHistoryTail");
		const preview = (rows: HistoryEntry[]) => {
			read.mockResolvedValueOnce(rows);
			return host.readManagedPreview("session.sqlite");
		};
		expect(await preview([answer, user, answer])).toEqual([answer, user, answer]);
		expect(await preview([result, answer, user, answer])).toEqual([user, answer]);
		expect(await preview([result, answer])).toEqual([]);
		expect(await preview([...Array<HistoryEntry>(38).fill(answer), user, answer])).toEqual([user, answer]);
		expect(await preview([])).toEqual([]);
	});
	it.each([
		["prompt", (host: DesktopRuntimeHost, request: PromptRequest) => host.prompt("s1", request)],
		[
			"promptWhenAvailable",
			(host: DesktopRuntimeHost, request: PromptRequest) => host.promptWhenAvailable("s1", request),
		],
		[
			"queuePromptIfRunning",
			(host: DesktopRuntimeHost, request: PromptRequest) => host.queuePromptIfRunning("s1", request),
		],
	] as const)("decorates %s before handing it to the runtime", async (method, call) => {
		const inner = vi.spyOn(RuntimeHost.prototype, method).mockResolvedValue({ status: "completed" } as never);
		const decoratedFor: Array<[string, PromptRequest]> = [];
		const host = new DesktopRuntimeHost({
			decoratePromptRequest: async (sessionId, request) => {
				decoratedFor.push([sessionId, request]);
				return decorated(request);
			},
		});

		await call(host, { text: "hi" });

		// 装饰器恰好为这个会话、拿原始请求跑了一次，运行时收到的是装饰后的请求。
		expect(decoratedFor).toEqual([["s1", { text: "hi" }]]);
		expect(inner.mock.calls[0]?.[1]).toEqual(decorated({ text: "hi" }));
	});

	it("passes the abort signal through promptWhenAvailable", async () => {
		const inner = vi.spyOn(RuntimeHost.prototype, "promptWhenAvailable").mockResolvedValue({} as never);
		const host = new DesktopRuntimeHost({ decoratePromptRequest: async (_id, request) => request });
		const signal = new AbortController().signal;
		await host.promptWhenAvailable("s1", { text: "hi" }, signal);
		expect(inner.mock.calls[0]?.[2]).toBe(signal);
	});

	it("still sends the original prompt when the decorator throws", async () => {
		const inner = vi.spyOn(RuntimeHost.prototype, "prompt").mockResolvedValue({} as never);
		const host = new DesktopRuntimeHost({
			decoratePromptRequest: async () => {
				throw new Error("boom");
			},
		});
		const request = { text: "hi" };
		await host.prompt("s1", request);
		expect(inner.mock.calls[0]?.[1]).toBe(request);
	});
});
