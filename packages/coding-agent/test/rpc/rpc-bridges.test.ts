import { afterEach, describe, expect, test, vi } from "vitest";
import { RpcExtensionUIBridge } from "../../src/rpc/rpc-extension-ui-bridge.js";
import { RpcHostBridge } from "../../src/rpc/rpc-host-bridge.js";
import type { RpcExtensionUIRequest, RpcHostRequest } from "../../src/rpc/rpc-types.js";

afterEach(() => {
	vi.useRealTimers();
});

describe("RPC extension UI bridge", () => {
	test("correlates dialog responses and keeps notification requests fire-and-forget", async () => {
		const requests: RpcExtensionUIRequest[] = [];
		const bridge = new RpcExtensionUIBridge((request) => requests.push(request), createRequestId);
		const context = bridge.createContext();

		const confirmation = context.confirm("Confirm", "Continue?");
		const confirmRequest = requests.at(-1);
		expect(confirmRequest).toMatchObject({
			type: "extension_ui_request",
			method: "confirm",
			title: "Confirm",
			message: "Continue?",
		});
		if (!confirmRequest) throw new Error("Expected confirm request");
		expect(
			bridge.handle({
				type: "extension_ui_response",
				id: confirmRequest.id,
				confirmed: true,
			}),
		).toBe(true);
		await expect(confirmation).resolves.toBe(true);

		context.notify("notice", "warning");
		expect(requests.at(-1)).toMatchObject({
			method: "notify",
			message: "notice",
			notifyType: "warning",
		});
		expect(
			bridge.handle({
				type: "extension_ui_response",
				id: "missing",
				cancelled: true,
			}),
		).toBe(false);
	});

	test("settles aborted, timed-out and disposed dialogs without leaking pending requests", async () => {
		vi.useFakeTimers();
		const requests: RpcExtensionUIRequest[] = [];
		const bridge = new RpcExtensionUIBridge((request) => requests.push(request), createRequestId);
		const context = bridge.createContext();
		const controller = new AbortController();

		const input = context.input("Input", "placeholder", { signal: controller.signal });
		controller.abort();
		await expect(input).resolves.toBeUndefined();

		const selection = context.select("Select", ["a"], { timeout: 25 });
		await vi.advanceTimersByTimeAsync(25);
		await expect(selection).resolves.toBeUndefined();

		const editor = context.editor("Editor", "draft");
		const editorRequest = requests.at(-1);
		if (!editorRequest) throw new Error("Expected editor request");
		bridge.dispose();
		await expect(editor).resolves.toBeUndefined();
		expect(bridge.handle({ type: "extension_ui_response", id: editorRequest.id, value: "late response" })).toBe(
			false,
		);
	});
});

describe("RPC host bridge", () => {
	test("correlates success and structured failure responses", async () => {
		const requests: RpcHostRequest[] = [];
		const host = new RpcHostBridge((request) => requests.push(request), createRequestId);
		const bridge = host.createBridge();

		const success = bridge.sendAttachment({ path: "image.png", kind: "image" });
		const successRequest = requests.at(-1);
		if (!successRequest) throw new Error("Expected host request");
		expect(
			host.handle({ type: "host_response", id: successRequest.id, success: true, data: { messageId: "m1" } }),
		).toBe(true);
		await expect(success).resolves.toEqual({ messageId: "m1" });

		const failure = bridge.sendAttachment({ path: "file.txt", kind: "file" });
		const failureRequest = requests.at(-1);
		if (!failureRequest) throw new Error("Expected host request");
		expect(
			host.handle({
				type: "host_response",
				id: failureRequest.id,
				success: false,
				error: "quota exhausted",
				errorCode: "quota_exhausted",
			}),
		).toBe(true);
		await expect(failure).rejects.toThrow("quota exhausted [quota_exhausted]");
		expect(host.handle({ type: "host_response", id: failureRequest.id, success: true })).toBe(false);
	});

	test("关闭后原调用方和迟到初始化都不能继续派发附件", async () => {
		vi.useFakeTimers();
		const requests: RpcHostRequest[] = [];
		const host = new RpcHostBridge((request) => requests.push(request), createRequestId, 25);
		const original = host.createBridge();
		host.dispose("transport retired");
		host.dispose("later cleanup");
		const results = Promise.allSettled(
			[original, host.createBridge()].map((bridge) => bridge.sendAttachment({ path: "retired.txt", kind: "file" })),
		);
		await vi.advanceTimersByTimeAsync(25);
		expect(requests).toEqual([]);
		expect(await results).toMatchObject(
			Array(2).fill({ status: "rejected", reason: { message: "transport retired" } }),
		);
	});

	test("空白请求 ID 不能用于附件交付", async () => {
		const requests: RpcHostRequest[] = [];
		const host = new RpcHostBridge(
			(request) => requests.push(request),
			() => " ",
		);
		await expect(host.createBridge().sendAttachment({ path: "file.txt", kind: "file" })).rejects.toThrow(
			"Invalid RPC host request ID",
		);
		expect(requests).toEqual([]);
	});

	test("写出失败后清理原请求，迟到成功不再被认领", async () => {
		vi.useFakeTimers();
		const host = new RpcHostBridge(
			() => {
				throw new Error("output closed");
			},
			() => "request",
		);
		await expect(host.createBridge().sendAttachment({ path: "file.txt", kind: "file" })).rejects.toThrow(
			"output closed",
		);
		expect(vi.getTimerCount()).toBe(0);
		expect(host.handle({ type: "host_response", id: "request", success: true })).toBe(false);
	});

	test("并发请求 ID 冲突不替换原关联，也不发出第二个附件", async () => {
		vi.useFakeTimers();
		const requests: RpcHostRequest[] = [];
		const host = new RpcHostBridge(
			(request) => requests.push(request),
			() => "same",
			25,
		);
		const bridge = host.createBridge();
		const results = Promise.allSettled(
			["first.txt", "second.txt"].map((path) => bridge.sendAttachment({ path, kind: "file" })),
		);
		host.handle({ type: "host_response", id: "same", success: true, data: { messageId: "first" } });
		await vi.advanceTimersByTimeAsync(25);
		expect(requests.map((r) => r.params.path)).toEqual(["first.txt"]);
		expect(await results).toMatchObject([
			{ status: "fulfilled", value: { messageId: "first" } },
			{ status: "rejected" },
		]);
	});

	test("rejects timed-out and disposed host requests", async () => {
		vi.useFakeTimers();
		const requests: RpcHostRequest[] = [];
		const host = new RpcHostBridge((request) => requests.push(request), createRequestId, 25);
		const bridge = host.createBridge();

		const timedOut = bridge.sendAttachment({ path: "image.png", kind: "image" });
		const timeoutExpectation = expect(timedOut).rejects.toThrow("did not respond within 25ms");
		await vi.advanceTimersByTimeAsync(25);
		await timeoutExpectation;

		const disposed = bridge.sendAttachment({ path: "file.txt", kind: "file" });
		const disposedRequest = requests.at(-1);
		if (!disposedRequest) throw new Error("Expected disposed host request");
		const disposeExpectation = expect(disposed).rejects.toThrow("transport closed");
		host.dispose("transport closed");
		await disposeExpectation;
		expect(host.handle({ type: "host_response", id: disposedRequest.id, success: true })).toBe(false);
	});
});

let requestId = 0;
function createRequestId(): string {
	requestId += 1;
	return `request-${requestId}`;
}
