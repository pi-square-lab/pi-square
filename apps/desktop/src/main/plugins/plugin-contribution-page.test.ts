import { EventEmitter, getEventListeners } from "node:events";
import type { WebContents } from "electron";
import { afterEach, expect, it, vi } from "vitest";
import { PLUGIN_CONTRIBUTION_CHANNELS as channels } from "../../shared/plugin-ipc.js";
import { registerPluginContributionPageIpc } from "../ipc/plugin-contribution-page.js";
import { invokeDesktopPluginHook } from "./coding-agent-hook-invocation.js";
import { getDesktopCodingAgentPluginRuntimeSource } from "./plugin-runtime-service.js";

const host = vi.hoisted(() => ({
	handlers: new Map<string, (event: unknown, id?: string, result?: unknown) => void>(),
	plugin: { id: "fixture", permissions: [], grantedPermissions: [] },
	rejection: undefined as string | undefined,
}));
vi.mock("electron", () => ({
	ipcMain: {
		handle: (key: string, fn: () => void) => host.handlers.set(key, fn),
		removeHandler: (key: string) => host.handlers.delete(key),
	},
}));
vi.mock("../logger.js", () => ({ getAppLogger: () => ({ debug() {}, warn() {} }) }));
vi.mock("../builtin-skills.js", () => ({ getBuiltinSkillPaths: () => [] }));
vi.mock("./plugin-catalog.js", () => ({
	listPlugins: () => [host.plugin],
	capturePluginEffectPermissions: () => ({ plugin: host.plugin, release() {} }),
	pluginAgentContributionService: {
		readHandlerInvocationRejection: () => host.rejection,
		readHookInvocationRejection: () => host.rejection,
	},
}));

const source = getDesktopCodingAgentPluginRuntimeSource();
const request = {
	pluginId: "fixture",
	handlerId: "handler",
	activationId: "current",
	session: { id: "family", cwd: "work", scenario: "project" },
	model: { provider: "offline", id: "test", api: "offline", input: ["text"] },
	conversation: { messages: [], messageCount: 0 },
	runtime: { activeToolNames: [], availableToolNames: [], runIndex: 1 },
};
const invoke = {
	tool: (signal?: AbortSignal) =>
		source.invokeTool(
			{
				...request,
				toolName: "test",
				toolId: "tool",
				input: {},
				trigger: { kind: "tool-call", timestamp: 1, toolCallId: "call" },
			},
			signal,
		),
	hook: (signal?: AbortSignal) =>
		invokeDesktopPluginHook(
			{ ...request, id: "hook", order: 1, eventName: "SessionStart", scope_use: ["project"] },
			request.session,
			{
				eventName: "SessionStart",
				source: "startup",
				sessionId: "family",
				cwd: "work",
				model: "test",
				permissionMode: "default",
			},
			signal,
		),
	continuation: (signal?: AbortSignal) =>
		source.invokeContinuation(
			{ ...request, providerId: "next", trigger: { kind: "continuation", timestamp: 1 } },
			signal,
		),
	prompt: (signal?: AbortSignal) =>
		source.invokeSystemPrompt(
			{
				...request,
				providerId: "provider",
				trigger: { kind: "agent-run", timestamp: 1 },
				systemPrompt: { base: { rendered: "hidden" }, current: { rendered: "hidden" } },
			},
			signal,
		),
};
const cases = [
	["tool", channels.TOOL_RESPONSE, { value: "valid" }, { value: "valid", effects: [] }],
	["hook", channels.HOOK_RESPONSE, { value: "valid" }, "valid"],
	[
		"continuation",
		channels.CONTINUATION_RESPONSE,
		{ value: { text: "more" } },
		{ value: { text: "more" }, effects: [] },
	],
	["prompt", channels.SYSTEM_PROMPT_RESPONSE, { value: [] }, []],
] as const;

let dispose: (() => void) | undefined;
function setup(loading = false, initiallyReady = true) {
	const sent: { requestId: string; systemPrompt?: unknown }[] = [];
	const throttling: boolean[] = [];
	const contents = Object.assign(new EventEmitter(), {
		mainFrame: { url: "file:///isolated-host.html", detached: false, isDestroyed: () => false },
		isDestroyed: () => false,
		isLoadingMainFrame: () => loading,
		isWaitingForResponse: (): boolean => false,
		send: (_channel: string, payload: (typeof sent)[number]) => {
			sent.push(payload);
		},
		setBackgroundThrottling: (value: boolean) => throttling.push(value),
	});
	dispose = registerPluginContributionPageIpc(contents as unknown as WebContents);
	const event = () => ({ sender: contents, senderFrame: contents.mainFrame });
	const ready = () => host.handlers.get(channels.HOST_READY)!(event());
	if (initiallyReady) ready();
	return { contents, event, ready, sent, throttling };
}
afterEach(() => {
	dispose?.();
	host.handlers.clear();
	host.rejection = undefined;
});

it("主文档已提交但资源仍在加载时注册，保留首个就绪信号", async () => {
	const { contents, event, sent } = setup(true);
	const result = invoke.tool();
	contents.emit("did-finish-load");
	if (sent.length) host.handlers.get(channels.TOOL_RESPONSE)!(event(), sent[0].requestId, { value: "ready" });
	await expect(result).resolves.toEqual({ value: "ready", effects: [] });
});

function cancelMainNavigation(contents: EventEmitter) {
	contents.emit("did-fail-provisional-load", {}, -3, "ERR_ABORTED", "file:///next.html", true, 1, 1);
}

it.each([true, false])("主帧取消后原页可以继续使用，原报告就绪=%s，在途回执不复活", async (initiallyReady) => {
	const { contents, ready, event, sent } = setup(false, initiallyReady);
	const respond = host.handlers.get(channels.TOOL_RESPONSE)!;
	const old = initiallyReady ? Promise.allSettled([invoke.tool()]) : undefined;
	contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false, url: "file:///next.html" });
	if (old) expect(await old).toMatchObject([{ status: "rejected" }]);
	cancelMainNavigation(contents);
	contents.emit("did-stop-loading");
	if (!initiallyReady) ready();
	const result = invoke.tool();
	if (old) respond(event(), sent[0].requestId, { value: "late" });
	if (sent.length > Number(initiallyReady)) respond(event(), sent.at(-1)!.requestId, { value: "restored" });
	await expect(result).resolves.toEqual({ value: "restored", effects: [] });
});

it.each([
	"other-frame",
	"crash",
	"still-loading",
	"subframe",
	"failed",
	"committed",
	"different-url",
	"detached",
	"waiting",
	"superseded",
	"wrong-target",
	"no-cancel",
])("导航未证实原页保留时不恢复就绪：%s", async (scenario) => {
	const { contents, sent, event, ready } = setup();
	contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false, url: "file:///next.html" });
	if (scenario === "other-frame") contents.mainFrame = { ...contents.mainFrame };
	if (scenario === "crash") contents.emit("render-process-gone");
	if (scenario === "still-loading") contents.isLoadingMainFrame = () => true;
	if (scenario === "waiting") contents.isWaitingForResponse = () => true;
	if (scenario === "detached") contents.mainFrame.detached = true;
	if (scenario === "different-url") contents.mainFrame.url = "file:///replacement.html";
	if (scenario === "superseded")
		contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false, url: "file:///next.html" });
	if (scenario === "committed") contents.emit("did-navigate");
	if (scenario === "subframe")
		contents.emit("did-fail-provisional-load", {}, -3, "ERR_ABORTED", "file:///next.html", false, 1, 1);
	else if (scenario === "failed")
		contents.emit("did-fail-provisional-load", {}, -2, "ERR_FAILED", "file:///next.html", true, 1, 1);
	else if (scenario === "wrong-target")
		contents.emit("did-fail-provisional-load", {}, -3, "ERR_ABORTED", "file:///other.html", true, 1, 1);
	else if (scenario !== "no-cancel") cancelMainNavigation(contents);
	contents.emit("did-stop-loading");
	if (scenario !== "committed") ready();
	const result = invoke.tool();
	if (sent.length) host.handlers.get(channels.TOOL_RESPONSE)!(event(), sent[0].requestId, { value: "unexpected" });
	await expect(result).rejects.toThrow(/loading|unavailable/);
	expect(sent).toEqual([]);
});

it.each(cases)("%s 同文档导航不取消，撤权后不得交付或再次派发", async (kind, channel, reply) => {
	const { contents, event, sent } = setup();
	const result = invoke[kind]();
	contents.emit("did-start-navigation", { isMainFrame: false, isSameDocument: false });
	contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
	host.rejection = "revoked";
	host.handlers.get(channel)!(event(), sent[0].requestId, reply);
	await expect(result).rejects.toThrow("revoked");
	await expect(invoke[kind]()).rejects.toThrow("revoked");
	expect(sent).toHaveLength(1);
});

it.each(cases)("%s 取消或崩溃立即结束等待，旧就绪信号不能复活页面", async (kind, channel, reply) => {
	const { contents, event, sent, ready } = setup();
	const controller = new AbortController();
	const result = Promise.allSettled([invoke[kind](controller.signal), invoke[kind]()]);
	controller.abort();
	host.handlers.get(channel)!(event(), sent[0].requestId, reply);
	contents.emit("render-process-gone");
	ready();
	const after = Promise.allSettled([invoke[kind]()]);
	for (const item of sent) host.handlers.get(channel)!(event(), item.requestId, reply);
	const retired =
		kind === "continuation" ? { status: "fulfilled", value: { value: null, effects: [] } } : { status: "rejected" };
	expect(await result).toMatchObject([retired, retired]);
	expect(await after).toMatchObject([retired]);
	expect(sent).toHaveLength(2);
});

it("坏回执和未授权 effects 只拒绝对应等待，不挂起下一次有效调用", async () => {
	const { event, sent } = setup();
	const respond = host.handlers.get(channels.TOOL_RESPONSE)!;
	const failed = invoke.tool();
	respond(event(), sent[0].requestId, null);
	await expect(failed).rejects.toThrow("Invalid plugin");
	const denied = invoke.tool();
	respond(event(), sent[1].requestId, {
		value: 1,
		effects: [{ type: "setToolEnabled", toolName: "read", enabled: true }],
	});
	await expect(denied).rejects.toThrow("cannot change runtime tool availability");
	const next = invoke.tool();
	host.handlers.get(channels.HOOK_RESPONSE)!(event(), sent[2].requestId, { error: "wrong channel" });
	respond(event(), sent[2].requestId, { value: 2 });
	await expect(next).resolves.toEqual({ value: 2, effects: [] });
});

it.each(cases)("%s 只接收原主帧的回执", async (kind, channel, reply, expected) => {
	const { contents, event, sent } = setup();
	const result = invoke[kind]();
	const id = sent[0].requestId;
	if (kind === "prompt") expect(JSON.stringify(sent[0].systemPrompt)).not.toContain("hidden");
	host.handlers.get(channel)!({ sender: contents, senderFrame: {} }, id, { error: "other frame" });
	host.handlers.get(channel)!(event(), id, reply);
	await expect(result).resolves.toEqual(expected);
});

it.each(cases)("%s 换页后原回执失效，重新就绪只接受新请求", async (kind, channel, reply, expected) => {
	const { contents, event, ready, sent, throttling } = setup();
	const old = Promise.allSettled([invoke[kind]()]);
	const previous = event();
	contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
	contents.mainFrame = { ...contents.mainFrame };
	contents.emit("did-navigate");
	host.handlers.get(channels.HOST_READY)!(previous);
	const loading = Promise.allSettled([invoke[kind]()]);
	const unexpected = sent.slice(1);
	for (const item of sent) host.handlers.get(channel)!(event(), item.requestId, reply);
	const retired =
		kind === "continuation" ? { status: "fulfilled", value: { value: null, effects: [] } } : { status: "rejected" };
	expect.soft((await old)[0]).toMatchObject(retired);
	await loading;
	expect.soft(unexpected).toEqual([]);
	ready();
	const next = invoke[kind]();
	host.handlers.get(channel)!(event(), sent[0].requestId, { error: "late" });
	host.handlers.get(channel)!(event(), sent.at(-1)!.requestId, reply);
	await expect(next).resolves.toEqual(expected);
	expect(throttling).toEqual(kind === "tool" ? [false, true, false, true] : []);
});

it.each(cases)("%s 发送失败即释放取消监听，卸载时结清所有等待", async (kind, channel, reply) => {
	const { contents, event, sent } = setup();
	const controller = new AbortController();
	vi.spyOn(contents, "send").mockImplementationOnce(() => {
		throw new Error("send failed");
	});
	await expect(invoke[kind](controller.signal)).rejects.toThrow("send failed");
	expect.soft(getEventListeners(controller.signal, "abort")).toHaveLength(0);
	const pending = Promise.allSettled([invoke[kind](controller.signal)]);
	dispose?.();
	dispose = undefined;
	expect.soft(getEventListeners(controller.signal, "abort")).toHaveLength(0);
	host.handlers.get(channel)?.(event(), sent[0].requestId, reply);
	controller.abort();
	expect((await pending)[0]).toMatchObject(
		kind === "continuation" ? { status: "fulfilled", value: { value: null, effects: [] } } : { status: "rejected" },
	);
});
