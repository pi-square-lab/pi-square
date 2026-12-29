import { mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { type Context, createAssistantMessage, createAssistantMessageEventStream, Type } from "@pi-square/ai";
import { RuntimeAgentRuntime } from "@pi-square/runtime-core";
import {
	createDurableProductRuntime,
	durableFamilyPath,
	listBoundDurableSessions,
} from "@pi-square/runtime-pi-durable";
import { expect, it, onTestFinished } from "vitest";
import { runPrompt } from "../../examples/sdk/01-minimal.js";
import { observeTools } from "../../examples/sdk/05-tools.js";
import { resumeSession, sessionCatalog } from "../../examples/sdk/11-sessions.js";
import { publishCodingAgentExecutionRuntimeDefinition } from "../../src/composition/index.js";
import {
	type CreateCodingAgentProductSessionOptions,
	createCodingAgentProductSession,
} from "../../src/public-api/host-services.js";
import {
	type CodingAgentSessionEvent,
	createCodingAgentHost,
	createCodingAgentSession,
	createCodingAgentSessionCatalog,
} from "../../src/public-api/sdk.js";
import { model } from "./isolated-host.js";
import { textEnvironment } from "./text-environment.js";

async function fixture(lookup = false, contextGrant?: AbortSignal) {
	const cwd = await mkdtemp(join(import.meta.dirname, ".pi-square-product-sdk-"));
	onTestFinished(() => rm(cwd, { recursive: true, force: true }));
	const root = join(cwd, "sessions");
	const runtime = new RuntimeAgentRuntime();
	onTestFinished(() => runtime.close());
	publishCodingAgentExecutionRuntimeDefinition(runtime);
	const frames: Context[] = [];
	const actions: unknown[] = [];
	const grants = new Set<string>();
	const binding = { cwd, agentId: "coding-agent", revision: contextGrant ? "sdk-context-v1" : "sdk-v1" };
	let next = 1;
	const directory: CreateCodingAgentProductSessionOptions["directory"] = {
		createSessionId() {
			const id = `sdk-${next++}`;
			grants.add(id);
			return id;
		},
		resolveSessionId(dir, path) {
			return [...grants].find((id) => durableFamilyPath(dir, id) === path);
		},
		resolveSessionPath: durableFamilyPath,
		catalog: {
			ownsSession: async (path) => !!directory.resolveSessionId(root, path),
			listSessions: async () =>
				(await listBoundDurableSessions(root, binding)).filter((item) => item.bound && grants.has(item.id)),
			listProjects: async () => [],
			async renameSession() {
				throw new Error("Read-only catalog");
			},
			async deleteSessionArtifacts() {
				throw new Error("Read-only catalog");
			},
		},
	};
	let notify!: (signal: AbortSignal) => void;
	const waiting = new Promise<AbortSignal>((resolve) => {
		notify = resolve;
	});
	let pause = false;
	function options(path?: string, revision = binding.revision): CreateCodingAgentProductSessionOptions {
		const product = createDurableProductRuntime({
			...(contextGrant && { contextDelivery: { signal: contextGrant } }),
			directory: root,
			revision,
			stream(actual, context, request) {
				frames.push(context);
				const output = createAssistantMessageEventStream();
				const message = createAssistantMessage({ api: actual.api, provider: actual.provider, model: actual.id });
				if (pause && request?.signal) {
					notify(request.signal);
					request.signal.addEventListener(
						"abort",
						() => {
							message.stopReason = "aborted";
							output.push({ type: "error", reason: "aborted", error: message });
						},
						{ once: true },
					);
				} else if (lookup && frames.length === 1) {
					message.stopReason = "toolUse";
					message.content.push({ type: "toolCall", id: "lookup-1", name: "lookup", arguments: { item: "book" } });
					output.push({ type: "done", reason: "toolUse", message });
				} else {
					message.content.push({ type: "text", text: `answer-${frames.length}` });
					output.push({ type: "done", reason: "stop", message });
				}
				return output;
			},
		});
		return {
			storage: path
				? { kind: "file-resume", conversationDir: root, sessionPath: path }
				: { kind: "file-create", conversationDir: root },
			product,
			directory,
			composition: {
				cwd,
				agentDir: cwd,
				agentRuntime: { runtime },
				initialModel: model,
				initialThinkingLevel: "off",
				modelRegistry: {
					refresh() {},
					getAvailable: () => [model],
					find: (provider, id) => (provider === model.provider && id === model.id ? model : undefined),
					getApiKey: async () => "offline",
					setServerToken() {},
					loadRemoteModels: async () => undefined,
				},
				hookConfigLayers: [],
				toolDisclosure: "full",
				createPluginRuntime: !lookup
					? undefined
					: () => ({
							readAgentPlugins: () => ({
								toolContributions: [
									{
										pluginId: "books",
										activationId: "v1",
										id: "lookup",
										handlerId: "lookup",
										name: "lookup",
										description: "lookup book",
										scope_use: ["cli"],
										parameters: Type.Object({ item: Type.String() }),
									},
								],
							}),
							async invokeTool({ input }) {
								actions.push(input);
								return { value: "found", effects: [] };
							},
						}),
				createToolEnvironment: () => ({ registrations: [], dispose() {} }),
				createSessionExecutionEnvironment: textEnvironment,
				resolveSystemPromptOptions: () => ({ customPrompt: "SDK product instructions", scenario: "cli" }),
			},
		};
	}
	async function open(path?: string, revision?: string) {
		const { session, diagnostics } = await createCodingAgentSession(options(path, revision));
		expect(diagnostics).toEqual([]);
		onTestFinished(() => session.close());
		return session;
	}
	return {
		open,
		options,
		root,
		cwd,
		frames,
		actions,
		runtime,
		grants,
		directory,
		waiting,
		pause: () => {
			pause = true;
		},
	};
}

it("随包示例经授权执行一次工具，重开和同键重提不再执行", async () => {
	const { options, actions, frames } = await fixture(true);
	const events: string[] = [];
	const initial = options();
	await observeTools(initial, "books", "once", (_, name, phase) => events.push(`${name}:${phase}`));
	expect(events).toEqual(["lookup:started", "lookup:completed"]);
	const row = await sessionCatalog(initial).findRecent();
	if (!row) throw new Error("Missing authorized session");
	const restored = await resumeSession(options(row.path));
	expect(restored).toMatchObject({ sessionId: row.id, lastAssistantText: "answer-2" });
	expect(await runPrompt(options(row.path), "books", "once", () => {})).toEqual(restored);
	expect(actions).toHaveLength(1);
	expect(frames).toHaveLength(2);
});

it("公开 SDK 未绑定时不读取旧目录或创建后备执行器", async () => {
	const { cwd, root, options, frames, runtime } = await fixture();
	const input = { ...options(), product: undefined };
	await expect(Reflect.apply(createCodingAgentSession, undefined, [input])).rejects.toThrow(/binding/);
	expect(() => Reflect.apply(createCodingAgentSessionCatalog, undefined, [{ cwd, conversationDir: root }])).toThrow(
		/directory/,
	);
	expect(frames).toEqual([]);
	expect(runtime.snapshot().instances).toEqual([]);
});

it("目录不返回已经撤权的行及无法反查的父路径", async () => {
	const { cwd, root, directory, grants } = await fixture();
	grants.add("child");
	const path = durableFamilyPath(root, "child");
	const alias = join(root, "other");
	const lookup = directory.resolveSessionId;
	directory.resolveSessionId = (dir, value) => (value === alias ? "parent" : lookup(dir, value));
	directory.catalog.listSessions = async () => [
		{
			id: "child",
			path,
			cwd,
			modifiedAt: 1,
			firstMessage: "visible",
			parentSessionPath: alias,
			parentEntryId: "private",
		},
	];
	const catalog = createCodingAgentSessionCatalog({ cwd, conversationDir: root, directory });
	expect(await catalog.list()).toEqual([{ id: "child", path, cwd, modifiedAt: 1, firstMessage: "visible" }]);
	directory.catalog.ownsSession = async () => false;
	expect(await catalog.list()).toEqual([]);
});

it("公开宿主关闭时归还当前写者，目录撤权立即影响离线查询", async () => {
	const { cwd, root, options, directory, grants, runtime } = await fixture();
	const host = createCodingAgentHost();
	onTestFinished(() => host.close());
	const { session } = await host.createSession(options());
	await session.prompt("host");
	const id = session.sessionId;
	await host.close();
	expect(runtime.snapshot().instances).toEqual([]);
	await expect(host.createSession(options())).rejects.toThrow(/closed/);
	const catalog = createCodingAgentSessionCatalog({ cwd, conversationDir: root, directory });
	expect(await catalog.findRecent()).toMatchObject({ id });
	grants.clear();
	expect(await catalog.list()).toEqual([]);
});

it("SDK 在同一门面新建、切回、冷重开，保留提交且原键不重发", async () => {
	const { open, root, cwd, frames, runtime, directory } = await fixture();
	const session = await open();
	const starts: string[] = [];
	session.subscribe((event) => {
		if (event.type === "agent_start") starts.push(session.sessionId);
	});
	const first = session.sessionFile!;
	expect(first).toBe(durableFamilyPath(root, "sdk-1"));
	await session.prompt("first", { messageId: "stable" });
	expect(session.getLastAssistantText()).toBe("answer-1");
	expect(frames[0].systemPrompt).toContain("SDK product instructions");
	await expect(session.newSession()).resolves.toBe(true);
	expect(session.sessionId).toBe("sdk-2");
	expect(session.messages).toEqual([]);
	await session.prompt("separate", { messageId: "stable" });
	await expect(session.switchSession(first)).resolves.toBe(true);
	expect(session.getLastAssistantText()).toBe("answer-1");
	await session.prompt("next");
	expect(starts).toEqual(["sdk-1", "sdk-2", "sdk-1"]);
	expect(frames[2].messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
	expect(JSON.stringify(frames[2].messages)).not.toContain("separate");
	await session.close();
	expect(runtime.snapshot().instances).toEqual([]);
	const rows = await directory.catalog.listSessions(cwd, root);
	expect(rows.map((row) => row.id).sort()).toEqual(["sdk-1", "sdk-2"]);
	const restored = await open(first);
	await restored.prompt("first", { messageId: "stable" });
	await expect(restored.prompt("changed", { messageId: "stable" })).rejects.toThrow(/conflict/);
	expect(restored.getLastAssistantText()).toBe("answer-3");
	await restored.prompt("cold");
	expect(frames).toHaveLength(4);
	expect(restored.messages).toHaveLength(6);
	await restored.close();
	expect((await readdir(root, { recursive: true })).filter((f) => f.endsWith(".jsonl"))).toEqual([]);
});

it("SDK 收到工具调用、提交结果和两次模型轮的终态，重开不再执行同一工具", async () => {
	const { open, frames, actions } = await fixture(true);
	const session = await open();
	const path = session.sessionFile!;
	const events: CodingAgentSessionEvent[] = [];
	session.subscribe((event) => events.push(event));
	await session.prompt("lookup", { messageId: "book" });
	expect(frames[1].messages.at(-1)).toMatchObject({ role: "toolResult", toolCallId: "lookup-1", isError: false });
	expect(events.filter((e) => e.type === "tool_execution_start" || e.type === "tool_execution_end")).toMatchObject([
		{ type: "tool_execution_start", toolName: "lookup", toolCallId: "lookup-1", args: { item: "book" } },
		{ type: "tool_execution_end", toolName: "lookup", toolCallId: "lookup-1", isError: false },
	]);
	expect(events.filter((e) => e.type === "turn_end")).toMatchObject([
		{ message: { stopReason: "toolUse" }, toolResults: [{ toolCallId: "lookup-1" }] },
		{ message: { stopReason: "stop" }, toolResults: [] },
	]);
	expect(events.at(-1)).toMatchObject({ type: "agent_end", messages: session.messages });
	await session.close();
	const resumed = await open(path);
	await resumed.prompt("lookup", { messageId: "book" });
	expect(resumed.getLastAssistantText()).toBe("answer-2");
	expect(actions).toEqual([{ item: "book" }]);
	expect(frames).toHaveLength(2);
});

it("受信 SDK 仅在独立授权后提交上下文和启动通知，重开不补发、撤权不续写", async () => {
	const grant = new AbortController();
	const { open, frames } = await fixture(false, grant.signal);
	const session = await open();
	const path = session.sessionFile!;
	const notice = { customType: "job-update", content: "finished task", display: true };
	await session.sendCustomMessage({ ...notice, content: "saved context", display: false });
	expect(frames).toEqual([]);
	expect(session.messages).toEqual([]);
	await session.sendCustomMessage(notice, { triggerTurn: true });
	expect(frames).toHaveLength(1);
	expect(JSON.stringify(frames[0].messages)).toContain("saved context");
	expect(JSON.stringify(frames[0].messages)).toContain("finished task");
	expect(session.messages.map((m) => m.role)).not.toContain("user");
	expect(session.getLastAssistantText()).toBe("answer-1");
	await session.close();
	const reopened = await open(path);
	expect(reopened.getLastAssistantText()).toBe("answer-1");
	grant.abort();
	await expect(reopened.sendCustomMessage(notice, { triggerTurn: true })).rejects.toThrow();
	expect(frames).toHaveLength(1);
});

it("SDK 拒绝争写、错代及撤销后的路径，不丢失当前会话或改走 JSONL", async () => {
	const { open, frames, root, runtime, grants } = await fixture();
	const session = await open();
	const first = session.sessionFile!;
	await expect(open(first)).rejects.toThrow(/writer/);
	await expect(
		session.newSession({
			setup: async () => {
				throw new Error("Unexpected JSONL seed");
			},
		}),
	).rejects.toThrow(/setup capability/);
	await expect(session.fork("not-authorized")).rejects.toThrow(/writer handoff/);
	expect(() => session.executeBash("echo disabled")).toThrow(/Bash capability/);
	await session.newSession();
	const second = session.sessionFile;
	grants.delete("sdk-1");
	await expect(session.switchSession(first)).rejects.toThrow(/Invalid SDK product session path/);
	await expect(open(join(root, "sdk-1.conversation.jsonl"))).rejects.toThrow(/Invalid SDK product session path/);
	expect(session.sessionFile).toBe(second);
	grants.add("sdk-1");
	await expect(open(first, "changed-revision")).rejects.toThrow(/binding mismatch/);
	await session.switchSession(first);
	await session.prompt("still usable");
	expect(frames).toHaveLength(1);
	await session.close();
	expect(runtime.snapshot().instances).toEqual([]);
});

it("SDK 新建不能跳过目录分配指定未授权的会话身份", async () => {
	const { options, root, directory, cwd, frames } = await fixture();
	const create = (sessionId: string) =>
		createCodingAgentProductSession({
			...options(),
			storage: { kind: "file-create", conversationDir: root, sessionId },
		});
	await expect(create("outside").then(({ session }) => session.close())).rejects.toThrow(
		/Invalid SDK product session path/,
	);
	expect(await readdir(cwd)).toEqual([]);
	const id = directory.createSessionId();
	const { session } = await create(id);
	try {
		expect(session.sessionId).toBe(id);
		expect(frames).toEqual([]);
	} finally {
		await session.close();
	}
});

it("缺少产品后端或绑定目录错配时，SDK 不创建备用执行历史", async () => {
	const { options, runtime, cwd, frames } = await fixture();
	const incomplete = options();
	Reflect.deleteProperty(incomplete.product, "createBackend");
	await expect(createCodingAgentProductSession(incomplete)).rejects.toThrow(/complete SDK product binding/);
	await expect(
		createCodingAgentProductSession({
			...options(),
			storage: { kind: "file-create", conversationDir: join(cwd, "other") },
		}),
	).rejects.toThrow(/product root mismatch/);
	expect(await readdir(cwd)).toEqual([]);
	expect(runtime.snapshot().instances).toEqual([]);
	expect(frames).toEqual([]);
});

it("目录核实期间撤权不能沿用旧许可，SDK 保留原会话", async () => {
	const { open, directory, grants, frames } = await fixture();
	const session = await open();
	const first = session.sessionFile!;
	await session.newSession();
	directory.catalog.ownsSession = async () => {
		grants.delete("sdk-1");
		return true;
	};
	await expect(session.switchSession(first)).rejects.toThrow(/Invalid SDK product session path/);
	expect(session.sessionId).toBe("sdk-2");
	expect(frames).toEqual([]);
});

it("SDK 中止真实在途产品轮，关闭后交还写者，重提不重启模型", async () => {
	const { open, pause, waiting, frames, directory, root } = await fixture();
	const session = await open();
	const path = session.sessionFile!;
	pause();
	const input = { messageId: "stop-once" };
	const running = session.prompt("stop", input);
	const signal = await waiting;
	await expect(session.switchSession(`${path}.other`)).rejects.toThrow(/Invalid SDK product session path/);
	await expect(session.switchSession("")).rejects.toThrow(/Invalid SDK product session path/);
	expect(signal.aborted).toBe(false);
	const other = directory.createSessionId();
	const owns = directory.catalog.ownsSession;
	directory.catalog.ownsSession = async () => false;
	await expect(session.switchSession(directory.resolveSessionPath(root, other))).rejects.toThrow(
		/Invalid SDK product session path/,
	);
	expect(signal.aborted).toBe(false);
	directory.catalog.ownsSession = owns;
	await expect(session.exportForkToNewFile("blocked")).rejects.toThrow(/writer handoff/);
	await expect(session.fork("blocked")).rejects.toThrow(/writer handoff/);
	await expect(session.newSession({ parentSession: path })).rejects.toThrow(/independent roots/);
	expect(signal.aborted).toBe(false);
	await session.abort();
	await running;
	expect(signal.aborted).toBe(true);
	await session.close();
	const restored = await open(path);
	await restored.prompt("stop", input);
	expect(frames).toHaveLength(1);
	expect(restored.isStreaming).toBe(false);
});
