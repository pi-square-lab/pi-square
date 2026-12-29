import { createAssistantMessage, type Message } from "@pi-square/ai";
import type { RemoteEventName, RemoteRequest } from "@pi-square/remote-control";
import type {
	HistoryEntry,
	PromptAttachmentRef,
	PromptRequest,
	SessionEvent,
	SessionStateSnapshot,
	SettingsPatch,
} from "@pi-square/runtime-core";
import { describe, expect, it, onTestFinished } from "vitest";
import type { DesktopSessionHistoryInfo } from "../../shared/session-access.js";
import type { DesktopConversationSession } from "../conversations/desktop-conversation-service.js";
import { DesktopUserQuestionBroker } from "../conversations/user-question-broker.js";
import { DesktopRemoteMirror, type RemoteMirrorRuntime } from "./desktop-remote-mirror.js";
import { RemoteOperationError } from "./remote-error-mapping.js";
import { keyForPath, pageTranscript, type TranscriptPage, toTranscript } from "./remote-transcript.js";

interface Emitted {
	readonly name: RemoteEventName;
	readonly payload?: unknown;
	readonly sessionId?: string;
}

const CONVERSATION_CWD = "/home/me/.pi-square/conversation";
const PROJECT_CWD = "/home/me/project";
const CONVERSATION_PATH = `${CONVERSATION_CWD}/.pi-square/sessions/${"a".repeat(64)}.pi/session.sqlite`;
const PROJECT_PATH = `${PROJECT_CWD}/.pi-square/sessions/${"b".repeat(64)}.pi/session.sqlite`;
const MANAGED_PATH = `${PROJECT_CWD}/.pi-square/sessions/${"c".repeat(64)}.pi/session.sqlite`;

function historyPage(history: readonly HistoryEntry[], { before, limit }: { before?: string; limit: number }) {
	const end = before ? Number(before) : history.length;
	const start = Math.max(0, end - limit);
	return {
		entries: history.slice(start, end),
		total: history.length,
		revision: 1,
		before: start ? String(start) : undefined,
	};
}

class FakeRuntime implements RemoteMirrorRuntime {
	async readDesktopHistoryPage(path: string, request: { before?: string; limit: number }) {
		return historyPage(await this.readDesktopHistory(path), request);
	}
	readonly handlers = new Map<string, Set<(event: SessionEvent) => void>>();
	readonly runningHandlers = new Set<(path: string, running: boolean, sessionId?: string) => void>();
	readonly messages = new Map<string, Message[]>();
	readonly paths = new Map<string, string>();
	readonly streaming = new Set<string>();
	readonly aborted: string[] = [];
	readonly running = new Set<string>();
	readonly settings: Array<{ sessionId: string; patch: SettingsPatch }> = [];
	readonly lease = new AbortController();
	readonly reads: string[] = [];
	allowCreate = true;
	activeManagedCwd?: (path: string) => string | undefined;
	selectManagedDesktopSession() {
		return this.allowCreate ? async () => ({ id: "rt-new" }) : undefined;
	}
	managedHistorySignal() {
		return this.lease.signal;
	}
	async readDesktopHistory(path: string) {
		this.reads.push(path);
		for (const [id, current] of this.paths) if (current === path) return this.getFullHistory(id);
		throw new Error("Unexpected history path");
	}
	model = { provider: "anthropic", id: "claude-fable-5-1", name: "Claude Fable 5.1" };
	thinkingLevel = "off";

	getState(sessionId: string): SessionStateSnapshot {
		return {
			sessionId,
			thinkingLevel: this.thinkingLevel,
			executionMode: "sandbox",
			isStreaming: this.streaming.has(sessionId),
			messageCount: this.messages.get(sessionId)?.length ?? 0,
			contextPercent: 12,
			contextWindow: 200_000,
			activeToolNames: [],
			model: this.model as unknown as SessionStateSnapshot["model"],
		};
	}
	subscribe(sessionId: string, handler: (event: SessionEvent) => void): () => void {
		// RuntimeHost 在返回取消函数前同步回放 created 及当前模型事件。
		handler({ sessionId, type: "session.lifecycle", phase: "created" } as SessionEvent);
		const set = this.handlers.get(sessionId) ?? new Set();
		set.add(handler);
		this.handlers.set(sessionId, set);
		return () => set.delete(handler);
	}
	emit(sessionId: string, event: Partial<SessionEvent> & { type: string }): void {
		for (const handler of this.handlers.get(sessionId) ?? []) handler({ sessionId, ...event } as SessionEvent);
	}
	getMessages(sessionId: string): Message[] {
		return this.messages.get(sessionId) ?? [];
	}
	getFullHistory(sessionId: string): HistoryEntry[] {
		return this.getMessages(sessionId).map((message) => ({ type: "message", message }) as HistoryEntry);
	}
	readSessionHistoryFromFile(): never {
		throw new Error("Unexpected legacy history read");
	}
	getRunningSessionPaths(): string[] {
		return [...this.running];
	}
	onRunningChanged(handler: (path: string, running: boolean, sessionId?: string) => void): () => void {
		this.runningHandlers.add(handler);
		return () => this.runningHandlers.delete(handler);
	}
	setRunning(path: string, sessionId: string, running: boolean): void {
		if (running) this.running.add(path);
		else this.running.delete(path);
		for (const handler of this.runningHandlers) handler(path, running, sessionId);
	}
	getSessionPath(sessionId: string): string | undefined {
		return this.paths.get(sessionId);
	}
	async abort(sessionId: string): Promise<void> {
		this.aborted.push(sessionId);
	}
	readSessionAvailableModels() {
		return [
			{
				provider: "anthropic",
				id: "claude-fable-5-1",
				name: "Claude Fable 5.1",
				api: "anthropic-messages",
				reasoning: true,
				input: ["text", "image"],
			},
			{
				provider: "zai",
				id: "glm-5",
				name: "GLM 5",
				api: "zai-openai-completions",
				reasoning: true,
				input: ["text"],
			},
			{ provider: "local", id: "tiny", name: "", api: "openai-completions", reasoning: false, input: ["text"] },
		] as never;
	}
	async updateSettings(sessionId: string, patch: SettingsPatch): Promise<void> {
		this.settings.push({ sessionId, patch });
		if (patch.modelKey) {
			const [provider, id] = patch.modelKey.split("/");
			this.model = { provider: provider ?? "", id: id ?? "", name: id ?? "" };
		}
		if (patch.thinkingLevel) this.thinkingLevel = patch.thinkingLevel;
	}
}

interface ManagedFixture {
	readHistory: boolean;
	resume?: boolean;
	id?: string;
	activeProject?: boolean;
	onOpen?: (session: DesktopConversationSession) => Promise<void>;
	onAccess?: () => Promise<void>;
	onPrompt?: () => Promise<void>;
}

function harness({
	managed,
	beforeList,
	beforeCreate,
	beforeUpload,
	onEmit,
}: {
	managed?: ManagedFixture;
	beforeList?: (cwd: string) => Promise<void>;
	beforeCreate?: () => Promise<void>;
	beforeUpload?: () => Promise<void>;
	onEmit?: (name: RemoteEventName) => void;
} = {}) {
	const runtime = new FakeRuntime();
	const broker = new DesktopUserQuestionBroker();
	const emitted: Emitted[] = [];
	const prompts: Array<{
		messageId?: string;
		sessionId: string;
		text: string;
		attachments?: PromptAttachmentRef[];
		promptRef?: PromptRequest["promptRef"];
	}> = [];
	const uploads: Array<{ sessionKey: string; kind: string; name: string; bytes: number }> = [];
	const sessionIds = new Map<string, string>([
		[CONVERSATION_PATH, "rt-chat"],
		[PROJECT_PATH, "rt-work"],
		...(managed ? [[MANAGED_PATH, "work"] as const] : []),
	]);
	for (const [path, id] of sessionIds) runtime.paths.set(id, path);
	const extraRows: DesktopSessionHistoryInfo[] = [];
	const opened: string[] = [];
	const created: string[] = [];
	const claims = new Map<string, () => void>();
	const names = new Map<string, string>();
	const deleted = new Set<string>();
	const pins = new Map<string, number>();
	const pinListeners = new Set<() => void>();
	const catalogListeners = new Set<() => void>();
	const entries = (cwd: string): DesktopSessionHistoryInfo[] =>
		[...listedEntries(cwd), ...extraRows.filter((row) => row.cwd === cwd)]
			.filter((entry) => !deleted.has(entry.path))
			.map((entry) => (names.has(entry.path) ? { ...entry, name: names.get(entry.path) } : entry));
	const listedEntries = (cwd: string): DesktopSessionHistoryInfo[] =>
		cwd === CONVERSATION_CWD
			? [
					{
						id: "rt-chat",
						path: CONVERSATION_PATH,
						// Each conversation session runs in its own workspace under the root (ADR-0007).
						cwd: `${CONVERSATION_CWD}/chat`,
						name: "整理周报",
						firstMessage: "帮我整理周报",
						modifiedAt: 200,
						lastMessagePreview: "已完成",
						access: { readHistory: true, resume: true, rename: true, delete: true },
					},
				]
			: cwd === PROJECT_CWD
				? [
						{
							id: managed ? (managed.id ?? "work") : "rt-work",
							path: managed ? MANAGED_PATH : PROJECT_PATH,
							cwd: PROJECT_CWD,
							firstMessage: "修复登录页 bug",
							modifiedAt: 100,
							access: { readHistory: true, resume: true, rename: true, delete: true },
						},
					]
				: [];
	const open = async (path: string): Promise<DesktopConversationSession> => ({
		sessionId: sessionIds.get(path) ?? "rt-new",
		sessionPath: path,
		cwd:
			path === CONVERSATION_PATH
				? `${CONVERSATION_CWD}/chat`
				: path.startsWith(PROJECT_CWD)
					? PROJECT_CWD
					: CONVERSATION_CWD,
		listCwd: path.startsWith(PROJECT_CWD) ? PROJECT_CWD : CONVERSATION_CWD,
		source: "interactive",
	});
	runtime.activeManagedCwd = (path) => {
		if (!runtime.running.has(path) || runtime.lease.signal.aborted || deleted.has(path)) return;
		if (path === MANAGED_PATH && (!managed?.readHistory || managed.activeProject === false)) return;
		return [...entries(PROJECT_CWD), ...entries(CONVERSATION_CWD)].find((entry) => entry.path === path)?.cwd;
	};
	const skillScopes: Array<string | undefined> = [];
	const fileCalls: Array<{ method: string; cwd: string; payload: unknown }> = [];
	const mirror = new DesktopRemoteMirror({
		runtime,
		conversations: {
			listSessions: async (cwd) => {
				await beforeList?.(cwd);
				return entries(cwd);
			},
			onTeamClaim: (path, listener) => {
				claims.set(path, listener);
				return () => claims.delete(path);
			},
			resolveSessionAccess: async (cwd, path, id) => {
				if (managed && path === MANAGED_PATH) {
					await managed.onAccess?.();
					return cwd === PROJECT_CWD && id === (managed.id ?? "work")
						? { readHistory: managed.readHistory, resume: managed.resume === true, rename: false, delete: false }
						: undefined;
				}
				if (sessionIds.get(path) !== id || deleted.has(path)) return;
				return { readHistory: true, resume: true, rename: true, delete: true };
			},
			openSession: async (path, mode, source) => {
				opened.push(path);
				const session = await open(path);
				if (managed && path === MANAGED_PATH) {
					expect([mode, source]).toEqual([undefined, "interactive"]);
					await managed.onOpen?.(session);
				}
				return session;
			},
			createSession: async (config, kind, source) => {
				const cwd = config?.cwd ?? CONVERSATION_CWD;
				created.push(cwd);
				await beforeCreate?.();
				expect([config?.scenario, kind, source]).toEqual(["project", "conversation", "interactive"]);
				const path = `${cwd}/.pi-square/sessions/${"d".repeat(64)}.pi/session.sqlite`;
				sessionIds.set(path, "rt-new");
				runtime.paths.set("rt-new", path);
				extraRows.push({
					id: "rt-new",
					path,
					cwd,
					firstMessage: "",
					modifiedAt: 300,
					access: { readHistory: true, resume: true, rename: false, delete: false },
				});
				return open(path);
			},
			promptInteractiveSession: async (sessionId, prompt) => {
				prompts.push({
					sessionId,
					text: prompt.text,
					...(prompt.messageId ? { messageId: prompt.messageId } : {}),
					...(prompt.attachments ? { attachments: prompt.attachments } : {}),
					...(prompt.promptRef ? { promptRef: prompt.promptRef } : {}),
				});
				await managed?.onPrompt?.();
				return { status: "completed", turnId: "recorded" };
			},
		},
		questions: broker,
		listProjects: async () => (managed?.activeProject === false ? [] : [{ cwd: PROJECT_CWD, name: "project" }]),
		listSkills: async (cwd) => {
			skillScopes.push(cwd);
			return [{ name: "pdf", description: "PDF", type: "skill", source: "builtin" }];
		},
		conversationCwd: CONVERSATION_CWD,
		conversationLabel: "对话",
		isConversationCwd: (cwd) => cwd.startsWith(CONVERSATION_CWD),
		emit: async (name, payload, sessionId) => {
			emitted.push({ name, payload, sessionId });
			onEmit?.(name);
		},
		deviceStatus: () => ({ deviceName: "MacBook", lanEndpoints: [], relayEnabled: true, runningSessionCount: 0 }),
		saveUpload: async (sessionKey, upload) => {
			await beforeUpload?.();
			uploads.push({ sessionKey, kind: upload.kind, name: upload.name, bytes: upload.bytes.byteLength });
			return `/uploads/${uploads.length}/${upload.name}`;
		},
		files: {
			list: async (cwd, payload) => {
				fileCalls.push({ method: "list", cwd, payload });
				return { path: "", entries: [] };
			},
			stat: async (cwd, payload) => {
				fileCalls.push({ method: "stat", cwd, payload });
				throw new RemoteOperationError("forbidden", "no");
			},
			read: async (cwd, payload) => {
				fileCalls.push({ method: "read", cwd, payload });
				return { data: "", offset: 0, totalSize: 0, modifiedAt: 1, mimeType: "text/plain" };
			},
		},
		sessionCommands: {
			rename: async (path, name) => void names.set(path, name),
			delete: async (path) => void deleted.add(path),
		},
		pins: {
			list: () => pins,
			set: (path, pinned) => {
				if (pinned) pins.set(path, pins.size + 1);
				else pins.delete(path);
				for (const listener of pinListeners) listener();
			},
			onChanged: (listener) => {
				pinListeners.add(listener);
				return () => pinListeners.delete(listener);
			},
		},
		onCatalogChanged: (listener) => {
			catalogListeners.add(listener);
			return () => catalogListeners.delete(listener);
		},
		coalesceMs: 5,
		listRefreshMs: 5,
	});
	const request = (method: RemoteRequest["method"], payload?: unknown, sessionId?: string) =>
		mirror.handleRequest({ type: "request", requestId: "r", method, payload, sessionId }, () => true, "paired-phone");
	const changeCatalog = () => {
		for (const listener of catalogListeners) listener();
	};
	return {
		extraRows,
		opened,
		created,
		claims,
		runtime,
		broker,
		emitted,
		prompts,
		uploads,
		mirror,
		request,
		names,
		deleted,
		pins,
		changeCatalog,
		skillScopes,
		fileCalls,
	};
}

async function managedPrompt(onEmit?: (name: RemoteEventName) => void) {
	const managed: ManagedFixture = { readHistory: true, resume: true };
	const h = harness({ managed, onEmit });
	onTestFinished(() => h.mirror.stop());
	await h.mirror.start();
	await h.request("session.list");
	const key = keyForPath(MANAGED_PATH);
	await h.request("session.open", undefined, key);
	return { ...h, managed, key, send: (text: string) => h.request("session.prompt", { text }, key) };
}

async function managedQuestion() {
	const h = await managedPrompt();
	h.runtime.running.add(MANAGED_PATH);
	h.runtime.streaming.add("work");
	await h.request("session.open", undefined, h.key);
	const controller = new AbortController();
	const detach = h.broker.setInteractiveHandler(
		(_request, signal) =>
			new Promise((resolve) => {
				signal?.addEventListener("abort", () => resolve({ cancelled: true, answers: [] }), { once: true });
			}),
	);
	onTestFinished(() => {
		controller.abort();
		detach();
	});
	const question = "选择范围？";
	const requestId = "managed-question";
	const ask = () =>
		h.broker.handle(
			{
				requestId,
				sessionId: "work",
				questions: [
					{
						question,
						header: "范围",
						options: [
							{ label: "全部", description: "" },
							{ label: "局部", description: "" },
						],
					},
				],
			},
			controller.signal,
		);
	const answer = { cancelled: false, answers: [{ question, answers: ["局部"] }] };
	const payload = { requestId, ...answer };
	const phone = {
		online: true,
		respond(data: unknown = payload, sessionId = h.key) {
			return h.mirror.handleRequest(
				{ type: "request", method: "session.respond", requestId: "frame", sessionId, payload: data },
				() => phone.online,
				"paired-phone",
			);
		},
	};
	return { ...h, ask, controller, phone, payload, answer, requestId };
}

async function managedHistory(live = false, length = 140) {
	const managed = { readHistory: true };
	const { runtime, mirror, request } = harness({ managed });
	onTestFinished(() => mirror.stop());
	const answer = createAssistantMessage({ api: "openai-responses", provider: "local", model: "test" });
	answer.content.push({ type: "text", text: "reply" });
	const history = Array.from(
		{ length },
		(_, i): HistoryEntry => ({
			type: "message",
			entryId: `pi:entry:${i + 1}`,
			message: i % 2 ? answer : { role: "user", content: `question ${i}`, timestamp: i },
		}),
	);
	const reads: (number | "full")[] = [];
	const reader = Object.assign(runtime, {
		async readDesktopHistoryPage(path: string, query: { limit: number; before?: string }) {
			expect(path).toBe(MANAGED_PATH);
			reads.push(query.limit);
			return historyPage(history, query);
		},
		async readDesktopHistory(path: string) {
			expect(path).toBe(MANAGED_PATH);
			reads.push("full");
			return history;
		},
	});
	if (live) {
		runtime.paths.set("work", MANAGED_PATH);
		runtime.streaming.add("work");
		runtime.running.add(MANAGED_PATH);
	}
	await mirror.start();
	await request("session.list");
	const key = keyForPath(MANAGED_PATH);
	await request("session.open", undefined, key);
	const page = (payload: unknown) => request("session.history", payload, key) as Promise<TranscriptPage>;
	return { history, reads, reader, managed, mirror, request, page };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 15));

describe("DesktopRemoteMirror", () => {
	it("旧根、JSONL 与未核实路径不能进入目录、运行订阅或被猜键重开", async () => {
		const h = harness();
		onTestFinished(() => h.mirror.stop());
		const paths = [
			"/home/me/.tengen/sessions/old.jsonl",
			"/home/me/.TENGEN2/old.sqlite",
			`${PROJECT_CWD}/history.JSONL`,
			PROJECT_PATH.replace(".pi-square", ".tengen"),
			PROJECT_PATH.replace(".pi-square", ".tengen2"),
			PROJECT_PATH.replace(".pi-square", "unregistered"),
		];
		for (const [index, path] of paths.entries()) {
			const id = `foreign-${index}`;
			h.extraRows.push({
				id,
				path,
				cwd: PROJECT_CWD,
				firstMessage: "private",
				modifiedAt: 500,
				access: { readHistory: true, resume: true, rename: true, delete: true },
			});
			h.runtime.paths.set(id, path);
			h.runtime.running.add(path);
		}
		await h.mirror.start();
		expect(JSON.stringify(await h.request("session.list"))).not.toContain("private");
		expect(h.mirror.diagnostics().liveSessionCount).toBe(0);
		for (const path of paths) {
			for (const method of ["session.open", "session.history", "session.prompt", "file.list", "model.list"] as const)
				await expect(h.request(method, { text: "no" }, keyForPath(path))).rejects.toMatchObject({
					code: "not_found",
				});
		}
		expect([h.opened, h.prompts, h.runtime.reads, h.fileCalls]).toEqual([[], [], [], []]);
	});

	it("撤销读取后立即清除摘要，拒绝旧键读写和自动接入", async () => {
		const h = await managedPrompt();
		h.managed.readHistory = false;
		expect(JSON.stringify(await h.request("session.list"))).not.toContain(h.key);
		h.runtime.setRunning(MANAGED_PATH, "work", true);
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(h.mirror.diagnostics().liveSessionCount).toBe(0);
		for (const method of [
			"session.history",
			"session.prompt",
			"session.configure",
			"file.read",
			"session.pin",
			"session.delete",
			"session.rename",
			"session.abort",
		] as const)
			await expect(
				h.request(method, { text: "blocked", title: "blocked", thinkingLevel: "off" }, h.key),
			).rejects.toMatchObject({ code: "not_found" });
		expect([h.opened, h.runtime.reads, h.fileCalls, h.prompts]).toEqual([[], [], [], []]);
	});

	it("目录尚未刷新时失去读取权，不自动旁观已知路径的新轮次", async () => {
		const h = await managedPrompt();
		h.managed.readHistory = false;
		h.runtime.messages.set("work", [{ role: "user", timestamp: 42, content: "private" }]);
		h.runtime.setRunning(MANAGED_PATH, "work", true);
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(h.mirror.diagnostics().liveSessionCount).toBe(0);
		expect(h.emitted).toEqual([]);
	});

	it("不能借指定会话文件的新建请求回退到默认工作区", async () => {
		const h = harness();
		onTestFinished(() => h.mirror.stop());
		await h.mirror.start();
		for (const payload of [{ sessionPath: "/old/a.jsonl" }, { projectCwd: 42 }, { projectCwd: "" }]) {
			await expect(h.request("session.create", payload)).rejects.toMatchObject({ code: "invalid_frame" });
		}
		expect(h.created).toEqual([]);
	});

	it.each([false, true])("手机链路失效时不认领创建回执（创建已开始：%s）", async (inFlight) => {
		let online = inFlight;
		const h = harness({
			beforeCreate: async () => {
				online = false;
			},
		});
		onTestFinished(() => h.mirror.stop());
		await h.mirror.start();
		await expect(
			h.mirror.handleRequest(
				{ type: "request", requestId: "frame", method: "session.create", payload: { projectCwd: PROJECT_CWD } },
				() => online,
			),
		).rejects.toMatchObject({ code: "unauthorized" });
		expect(h.created).toEqual(inFlight ? [PROJECT_CWD] : []);
		expect(h.mirror.diagnostics().liveSessionCount).toBe(0);
	});

	it("手机查权期间断连不能再触发交互打开", async () => {
		const h = await managedPrompt();
		let online = true;
		h.managed.onAccess = async () => {
			online = false;
		};
		await expect(
			h.mirror.handleRequest(
				{
					type: "request",
					requestId: "frame",
					method: "session.prompt",
					sessionId: h.key,
					payload: { text: "old" },
				},
				() => online,
			),
		).rejects.toMatchObject({ code: "unauthorized" });
		expect([h.opened, h.prompts, h.emitted]).toEqual([[], [], []]);
	});

	it("目录查询中归档项目，不公布正在消失的目录项", async () => {
		const managed: ManagedFixture = {
			readHistory: true,
			onAccess: async () => {
				managed.activeProject = false;
			},
		};
		const h = harness({ managed });
		onTestFinished(() => h.mirror.stop());
		await h.mirror.start();
		expect(JSON.stringify(await h.request("session.list"))).not.toContain(keyForPath(MANAGED_PATH));
		await expect(h.request("session.open", {}, keyForPath(MANAGED_PATH))).rejects.toMatchObject({
			code: "not_found",
		});
	});

	it("已授权项目按原目录创建，使用同一会话键重开、发问及读回", async () => {
		const h = harness();
		onTestFinished(() => h.mirror.stop());
		await h.mirror.start();
		const { session } = (await h.request("session.create", { projectCwd: PROJECT_CWD })) as {
			session: { id: string; projectCwd: string };
		};
		expect(session.projectCwd).toBe(PROJECT_CWD);
		const path = h.runtime.paths.get("rt-new")!;
		expect(session.id).toBe(keyForPath(path));
		await h.request("session.open", {}, session.id);
		expect(h.opened).toEqual([]);
		await h.request("session.prompt", { text: "new" }, session.id);
		expect(h.prompts).toEqual([{ sessionId: "rt-new", text: "new" }]);
		h.runtime.messages.set("rt-new", [{ role: "user", timestamp: 1, content: "new" }]);
		expect(await h.request("session.history", {}, session.id)).toMatchObject({ entries: [{ text: "new" }] });
	});

	it("未授权的项目和对话子目录不能触发新建", async () => {
		const h = harness();
		h.runtime.allowCreate = false;
		for (const projectCwd of [PROJECT_CWD, CONVERSATION_CWD, `${CONVERSATION_CWD}/.tengen`, "/home/me/.tengen2"])
			await expect(h.request("session.create", { projectCwd })).rejects.toMatchObject({ code: "not_found" });
		expect(h.created).toEqual([]);
	});

	it.each(["撤权", "Team 接管", "换路径"])("%s 时取消实时订阅，不转发缓存中的流式正文", async (change) => {
		const h = await managedPrompt();
		await h.send("hello");
		h.emitted.length = 0;
		h.runtime.emit("work", { channel: "assistant", type: "text_delta", delta: "private" } as never);
		if (change === "撤权") h.runtime.lease.abort();
		else if (change === "Team 接管") h.claims.get(MANAGED_PATH)?.();
		else h.runtime.emit("work", { type: "session.path_changed", path: "/home/me/.tengen/other.jsonl" });
		h.runtime.emit("work", { type: "session.lifecycle", phase: "agent_end" });
		expect(h.mirror.diagnostics().liveSessionCount).toBe(0);
		expect(h.emitted).toEqual([]);
		await expect(h.request("session.history", {}, h.key)).rejects.toMatchObject({ code: "not_found" });
	});
	it("lists sessions across the conversation root and every project with opaque ids", async () => {
		const { mirror, request, runtime } = harness();
		await mirror.start();
		runtime.running.add(PROJECT_PATH);
		const result = (await request("session.list")) as { sessions: Array<Record<string, unknown>> };
		expect(
			result.sessions.map((session) => [session.id, session.title, session.projectName, session.status]),
		).toEqual([
			[keyForPath(CONVERSATION_PATH), "整理周报", "对话", "idle"],
			[keyForPath(PROJECT_PATH), "修复登录页 bug", "project", "running"],
		]);
		expect(JSON.stringify(result)).not.toContain(".jsonl");
		const projects = (await request("project.list")) as { projects: Array<Record<string, unknown>> };
		expect(projects.projects.map((project) => [project.name, project.kind, project.sessionCount])).toEqual([
			["对话", "conversation", 1],
			["project", "project", 1],
		]);
		mirror.stop();
	});

	it("keeps skills as text and echoes what the phone typed", async () => {
		const { mirror, request, emitted, prompts } = harness();
		await mirror.start();
		await request("session.list");
		const key = keyForPath(CONVERSATION_PATH);
		await request("session.open", undefined, key);

		await request("session.prompt", { text: '@skill:"pdf tools" 写周报' }, key);
		expect(prompts).toEqual([{ sessionId: "rt-chat", text: '@skill:"pdf tools" 写周报' }]);
		expect(emitted.find((event) => event.name === "session.message")?.payload).toMatchObject({
			kind: "user",
			text: '@skill:"pdf tools" 写周报',
		});
		mirror.stop();
	});

	it("lists skills scoped to a known project only, without needing a session", async () => {
		const { request, skillScopes } = harness();
		const result = (await request("skill.list", { cwd: PROJECT_CWD })) as { skills: Array<{ name: string }> };
		expect(result.skills.map((skill) => skill.name)).toEqual(["pdf"]);
		await request("skill.list", { cwd: "/etc" });
		await request("skill.list", { cwd: CONVERSATION_CWD });
		await request("skill.list");
		expect(skillScopes).toEqual([PROJECT_CWD, undefined, undefined, undefined]);
	});

	it("runs a phone-originated turn: echoes the prompt, streams coalesced text and tool phases, ends the turn", async () => {
		const { mirror, request, runtime, emitted, prompts } = harness();
		await mirror.start();
		await request("session.list");
		const key = keyForPath(CONVERSATION_PATH);

		const opened = (await request("session.open", undefined, key)) as { state: { status: string; model?: string } };
		expect(opened.state).toMatchObject({ status: "idle", model: "Claude Fable 5.1" });

		await request("session.prompt", { text: "继续" }, key);
		expect(prompts).toEqual([{ sessionId: "rt-chat", text: "继续" }]);
		expect(
			emitted.map((event) => [
				event.name,
				(event.payload as { kind?: string; status?: string }).kind ?? (event.payload as { status?: string }).status,
			]),
		).toEqual([
			["session.message", "user"],
			["session.state", "running"],
		]);
		emitted.length = 0;

		// The runtime now reports the turn; the user message must not be echoed twice.
		runtime.messages.set("rt-chat", [{ role: "user", content: "继续", timestamp: 5 } as Message]);
		runtime.emit("rt-chat", { type: "session.lifecycle", phase: "agent_start" } as never);
		runtime.emit("rt-chat", { channel: "assistant", type: "text_delta", contentIndex: 0, delta: "好" } as never);
		runtime.emit("rt-chat", { channel: "assistant", type: "text_delta", contentIndex: 0, delta: "的，" } as never);
		runtime.emit("rt-chat", {
			type: "tool.start",
			toolCallId: "t1",
			toolName: "web_search",
			args: { q: "x" },
		} as never);
		runtime.emit("rt-chat", {
			type: "tool.end",
			toolCallId: "t1",
			toolName: "web_search",
			isError: false,
			result: "ok",
			durationMs: 12,
		} as never);
		runtime.emit("rt-chat", {
			channel: "assistant",
			type: "text_delta",
			contentIndex: 0,
			delta: "完成了。",
		} as never);
		runtime.emit("rt-chat", { type: "session.lifecycle", phase: "agent_end" } as never);
		await flush();

		const names = emitted
			.filter((event) => event.name !== "session.list")
			.map((event) => `${event.name}:${JSON.stringify(event.payload)}`);
		expect(names.filter((name) => name.includes('"kind":"user"'))).toEqual([]);
		expect(names).toContain('session.message:{"kind":"assistant_delta","text":"好的，"}');
		expect(names).toContain(
			'session.tool:{"toolCallId":"t1","toolName":"web_search","phase":"started","args":"{\\"q\\":\\"x\\"}"}',
		);
		expect(names).toContain('session.message:{"kind":"assistant_delta","text":"完成了。"}');
		expect(names.some((name) => name.startsWith('session.message:{"kind":"turn_end"'))).toBe(true);
		expect(names.at(-1)).toBe('session.state:{"status":"completed"}');
		expect(emitted.filter((event) => event.name !== "session.list").every((event) => event.sessionId === key)).toBe(
			true,
		);
		mirror.stop();
	});

	it("replays a desktop-originated user message and relays questions both ways", async () => {
		const { mirror, request, runtime, emitted, broker } = harness();
		await mirror.start();
		await request("session.list");
		const key = keyForPath(PROJECT_PATH);

		// The desktop window starts a turn: the mirror follows it via running-changed.
		runtime.messages.set("rt-work", [{ role: "user", content: "把测试跑一遍", timestamp: 10 } as Message]);
		runtime.setRunning(PROJECT_PATH, "rt-work", true);
		await flush();
		runtime.emit("rt-work", { type: "session.lifecycle", phase: "agent_start" } as never);
		await flush();
		expect(
			emitted.some(
				(event) => event.name === "session.message" && (event.payload as { text?: string }).text === "把测试跑一遍",
			),
		).toBe(true);
		expect(emitted.some((event) => event.name === "session.list")).toBe(true);
		emitted.length = 0;

		broker.setInteractiveHandler(() => new Promise(() => undefined));
		const pending = broker.handle({
			requestId: "q1",
			sessionId: "rt-work",
			questions: [{ question: "覆盖旧文件？", header: "确认", options: [{ label: "是", description: "" }] }],
		});
		await flush();
		expect(emitted.map((event) => event.name)).toEqual(["session.input", "session.state"]);
		expect(emitted[1]?.payload).toMatchObject({ status: "waiting_input", pendingQuestion: { requestId: "q1" } });

		// The turn keeps reporting usage while it waits; that must not tell the phone the question is gone.
		runtime.emit("rt-work", { type: "usage.update", contextPercent: 40 } as never);
		await flush();
		expect(emitted[2]).toMatchObject({
			name: "session.state",
			payload: { status: "waiting_input", contextPercent: 40, pendingQuestion: { requestId: "q1" } },
		});
		emitted.splice(2);

		await request(
			"session.respond",
			{ requestId: "q1", cancelled: false, answers: [{ question: "覆盖旧文件？", answers: ["是"] }] },
			key,
		);
		await expect(pending).resolves.toEqual({
			cancelled: false,
			answers: [{ question: "覆盖旧文件？", answers: ["是"] }],
		});
		await flush();
		expect(emitted.map((event) => event.name)).toEqual([
			"session.input",
			"session.state",
			"session.input",
			"session.state",
		]);
		expect(emitted[2]?.payload).toEqual({ kind: "resolved", requestId: "q1" });
		expect(emitted[3]?.payload).not.toHaveProperty("pendingQuestion");

		await request("session.abort", undefined, key);
		expect(runtime.aborted).toEqual(["rt-work"]);
		mirror.stop();
	});

	it("hands a prompt the pictures and files the phone uploaded first, each upload used once", async () => {
		const { mirror, request, prompts, uploads } = harness();
		await mirror.start();
		await request("session.list");
		const key = keyForPath(CONVERSATION_PATH);
		const photo = (await request(
			"session.upload",
			{
				kind: "image",
				name: "photo.jpg",
				mimeType: "image/jpeg",
				data: Buffer.from("jpeg bytes").toString("base64"),
			},
			key,
		)) as { uploadId: string };
		const notes = (await request(
			"session.upload",
			{ kind: "file", name: "notes.txt", mimeType: "text/plain", data: Buffer.from("hello").toString("base64") },
			key,
		)) as { uploadId: string };
		expect(uploads).toEqual([
			{ sessionKey: key, kind: "image", name: "photo.jpg", bytes: 10 },
			{ sessionKey: key, kind: "file", name: "notes.txt", bytes: 5 },
		]);

		await request("session.prompt", { text: "看看这些", attachments: [photo.uploadId, notes.uploadId] }, key);
		expect(prompts).toEqual([
			{
				sessionId: "rt-chat",
				text: "看看这些",
				attachments: [
					{ kind: "image", path: "/uploads/1/photo.jpg" },
					{ kind: "file", path: "/uploads/2/notes.txt" },
				],
			},
		]);
		await expect(
			request("session.prompt", { text: "again", attachments: [photo.uploadId] }, key),
		).rejects.toMatchObject({ code: "not_found" });
		mirror.stop();
	});

	it("refuses uploads that are empty, oversized, or used from another session", async () => {
		const { mirror, request } = harness();
		await mirror.start();
		await request("session.list");
		const chat = keyForPath(CONVERSATION_PATH);
		const work = keyForPath(PROJECT_PATH);
		await expect(request("session.upload", { kind: "file", name: "x", data: "" }, chat)).rejects.toMatchObject({
			code: "invalid_frame",
		});
		const huge = Buffer.alloc(800 * 1024).toString("base64");
		await expect(request("session.upload", { kind: "file", name: "x", data: huge }, chat)).rejects.toMatchObject({
			code: "invalid_frame",
		});
		const upload = (await request(
			"session.upload",
			{ kind: "file", name: "a.txt", mimeType: "text/plain", data: Buffer.from("a").toString("base64") },
			chat,
		)) as { uploadId: string };
		await expect(
			request("session.prompt", { text: "hi", attachments: [upload.uploadId] }, work),
		).rejects.toMatchObject({ code: "not_found" });
		mirror.stop();
	});

	it("lists models with the desktop's thinking menu and switches model and level", async () => {
		const { mirror, request, runtime } = harness();
		await mirror.start();
		await request("session.list");
		const key = keyForPath(CONVERSATION_PATH);
		const listed = (await request("model.list", undefined, key)) as { models: Array<Record<string, unknown>> };
		expect(listed.models.map((model) => [model.key, model.name, model.thinkingLevels, model.supportsImage])).toEqual([
			["anthropic/claude-fable-5-1", "Claude Fable 5.1", ["off", "low", "medium", "high"], true],
			["zai/glm-5", "GLM 5", ["none", "minimal", "low", "medium", "high", "max"], false],
			["local/tiny", "tiny", [], false],
		]);

		const configured = (await request("session.configure", { modelKey: "zai/glm-5", thinkingLevel: "max" }, key)) as {
			state: Record<string, unknown>;
		};
		expect(runtime.settings).toEqual([
			{ sessionId: "rt-chat", patch: { modelKey: "zai/glm-5", thinkingLevel: "max" } },
		]);
		expect(configured.state).toMatchObject({ modelKey: "zai/glm-5", thinkingLevel: "max" });
		await expect(request("session.configure", { modelKey: "nope/none" }, key)).rejects.toMatchObject({
			code: "not_found",
		});
		runtime.streaming.add("rt-chat");
		await expect(request("session.configure", { thinkingLevel: "low" }, key)).rejects.toMatchObject({ code: "busy" });
		mirror.stop();
	});

	it("rejects prompts for busy sessions and unknown ids with protocol-mappable errors", async () => {
		const { mirror, request, runtime } = harness();
		await mirror.start();
		await request("session.list");
		const key = keyForPath(CONVERSATION_PATH);
		await request("session.open", undefined, key);
		runtime.streaming.add("rt-chat");
		await expect(request("session.prompt", { text: "again" }, key)).rejects.toMatchObject({ code: "busy" });
		await expect(request("session.open", undefined, "nope")).rejects.toMatchObject({ code: "not_found" });
		mirror.stop();
	});

	it("renames a session the way the sidebar does and returns the new title", async () => {
		const { mirror, request, names } = harness();
		await mirror.start();
		await request("session.list");
		const key = keyForPath(PROJECT_PATH);
		const renamed = (await request("session.rename", { title: "  修登录页  " }, key)) as {
			session: { title: string };
		};
		expect(names.get(PROJECT_PATH)).toBe("修登录页");
		expect(renamed.session.title).toBe("修登录页");
		await expect(request("session.rename", { title: "   " }, key)).rejects.toMatchObject({ code: "invalid_frame" });
		mirror.stop();
	});

	it("pins and unpins through the desktop's pins and keeps pinned sessions listed", async () => {
		const { mirror, request, emitted } = harness();
		await mirror.start();
		await request("session.list");
		const key = keyForPath(PROJECT_PATH);
		const pinned = (await request("session.pin", { pinned: true }, key)) as { session: { pinnedAt?: number } };
		expect(pinned.session.pinnedAt).toBe(1);
		await flush();
		expect(emitted.some((event) => event.name === "session.list")).toBe(true);
		const unpinned = (await request("session.pin", { pinned: false }, key)) as { session: { pinnedAt?: number } };
		expect(unpinned.session.pinnedAt).toBeUndefined();
		mirror.stop();
	});

	it("tells the phone when the desktop pins, renames or deletes a session", async () => {
		const { mirror, request, emitted, pins, changeCatalog } = harness();
		await mirror.start();
		await request("session.list");
		pins.set(CONVERSATION_PATH, 7);
		changeCatalog();
		await flush();
		const lists = emitted.filter((event) => event.name === "session.list");
		expect(lists).toHaveLength(1);
		const sessions = (lists[0]?.payload as { sessions: Array<{ id: string; pinnedAt?: number }> }).sessions;
		expect(sessions.find((session) => session.id === keyForPath(CONVERSATION_PATH))?.pinnedAt).toBe(7);
		mirror.stop();
	});

	it("deletes an idle session and forgets it, but refuses one mid-turn", async () => {
		const { mirror, request, runtime, deleted } = harness();
		await mirror.start();
		await request("session.list");
		const chat = keyForPath(CONVERSATION_PATH);
		await request("session.open", undefined, chat);
		runtime.streaming.add("rt-chat");
		await expect(request("session.delete", undefined, chat)).rejects.toMatchObject({ code: "busy" });
		expect(deleted.size).toBe(0);
		runtime.streaming.delete("rt-chat");
		expect(await request("session.delete", undefined, chat)).toEqual({ deleted: true });
		expect([...deleted]).toEqual([CONVERSATION_PATH]);
		await expect(request("session.open", undefined, chat)).rejects.toMatchObject({ code: "not_found" });
		const list = (await request("session.list")) as { sessions: Array<{ id: string }> };
		expect(list.sessions.map((session) => session.id)).toEqual([keyForPath(PROJECT_PATH)]);
		mirror.stop();
	});

	it("answers file requests against the session's own working directory, not its project", async () => {
		const { request, fileCalls } = harness();
		await request("session.list");
		const key = keyForPath(CONVERSATION_PATH);
		await request("file.list", { path: "out" }, key);
		await request("file.read", { path: "a.md", offset: 0 }, key);
		await expect(request("file.stat", { path: "~/.ssh/id_rsa" }, key)).rejects.toMatchObject({ code: "forbidden" });
		expect(fileCalls).toEqual([
			{ method: "list", cwd: `${CONVERSATION_CWD}/chat`, payload: { path: "out" } },
			{ method: "read", cwd: `${CONVERSATION_CWD}/chat`, payload: { path: "a.md", offset: 0 } },
			{ method: "stat", cwd: `${CONVERSATION_CWD}/chat`, payload: { path: "~/.ssh/id_rsa" } },
		]);
		await expect(request("file.list", {}, "unknown")).rejects.toMatchObject({ code: "not_found" });
	});

	it("reads only a bounded offline first page, aligns the turn and pages back with the original cursor", async () => {
		const { mirror, request, runtime } = harness();
		const answer = createAssistantMessage({ api: "openai-responses", provider: "local", model: "test" });
		answer.content.push({ type: "text", text: "reply" });
		const history = Array.from(
			{ length: 125 },
			(_, i): HistoryEntry => ({
				type: "message",
				entryId: `entry-${i}`,
				message: i % 2 ? { role: "user", content: `question ${i}`, timestamp: i } : answer,
			}),
		);
		let live = false;
		const limits: number[] = [];
		Object.assign(runtime, {
			async readDesktopHistoryPage(path: string, query: { limit: number; before?: string }) {
				if (path !== CONVERSATION_PATH) throw new Error("Unexpected page read");
				limits.push(query.limit);
				return historyPage(live ? runtime.getFullHistory("rt-chat") : history, query);
			},
			async readDesktopHistory() {
				throw new Error("Unexpected full read");
			},
		});
		await mirror.start();
		try {
			await request("session.list");
			const key = keyForPath(CONVERSATION_PATH);
			const newest = await request("session.history", { limit: 3.9 }, key);
			expect(newest).toMatchObject({
				entries: [
					{ id: "entry-123", text: "question 123" },
					{ id: "entry-124", text: "reply" },
				],
				hasMore: true,
				state: { status: "idle" },
			});
			expect(await request("session.history", { limit: 0 }, key)).toMatchObject({
				entries: [{ id: "entry-124" }],
				hasMore: true,
			});
			const capped = (await request("session.history", { limit: 500 }, key)) as { entries: unknown[] };
			expect(capped.entries).toHaveLength(120);
			expect(limits.every((limit) => limit > 0 && limit <= 128)).toBe(true);
			expect(await request("session.history", { limit: 2, before: "entry-123" }, key)).toMatchObject({
				entries: [{ id: "entry-121" }, { id: "entry-122" }],
				hasMore: true,
			});
			expect(await request("session.history", { limit: 2, before: "" }, key)).toMatchObject({
				entries: [],
				hasMore: false,
			});
			for (const limit of [undefined, "2", Number.NaN, Infinity]) {
				const legacy = (await request("session.history", { limit }, key)) as { entries: unknown[] };
				expect(legacy.entries).toHaveLength(history.length);
			}
			runtime.running.add(CONVERSATION_PATH);
			expect(await request("session.history", { limit: 1 }, key)).toMatchObject({
				entries: [{ id: "entry-124" }],
				state: { status: "running" },
			});
			runtime.running.clear();
			await request("session.open", undefined, key);
			live = true;
			runtime.messages.set("rt-chat", [{ role: "user", content: "live", timestamp: 10 }]);
			expect(await request("session.history", { limit: 1 }, key)).toMatchObject({
				entries: [{ text: "live" }],
				hasMore: false,
			});
			live = false;
			runtime.getFullHistory = () => {
				throw new Error("Disposed handle");
			};
			expect(await request("session.history", { limit: 3.9 }, key)).toMatchObject({
				entries: [{ id: "entry-123" }, { id: "entry-124" }],
				hasMore: true,
			});
		} finally {
			mirror.stop();
		}
	});

	it.each([false, true])("手机每次回看 40 条，受管全程只按页取回，末页保留原游标语义（运行中：%s）", async (live) => {
		const { history, reads, page } = await managedHistory(live);
		const transcript = toTranscript(history);
		let before: string | undefined;
		for (const count of [40, 40, 40, 20]) {
			const payload = { limit: 40, before };
			const result = await page(payload);
			expect(result).toMatchObject({
				...pageTranscript(transcript, payload),
				state: { status: live ? "running" : "idle" },
			});
			expect(result.entries).toHaveLength(count);
			expect(result.hasMore).toBe(count === 40);
			before = result.entries[0]?.id;
		}
		expect(reads).not.toContain("full");
	});

	it("在线大历史按字节和轮次裁剪，游标越过尾窗仍不整读", async () => {
		const { history, reads, page } = await managedHistory(true, 5000);
		const answer = createAssistantMessage({ api: "openai-responses", provider: "local", model: "test" });
		answer.content.push({ type: "text", text: "文".repeat(75000) });
		history[4958] = { type: "message", entryId: "large-1", message: answer };
		history[4959] = { type: "message", entryId: "large-2", message: answer };
		const transcript = toTranscript(history);
		let before: string | undefined;
		for (const limit of [40, 40, 4.9, 120, "40", 1]) {
			const request = { limit, before };
			const result = await page(request);
			expect(result).toMatchObject(pageTranscript(transcript, request));
			before = result.entries[0].id;
		}
		expect(reads).not.toContain("full");
		expect(Math.max(...reads.map(Number))).toBeLessThanOrEqual(128);
	});

	it("较早的工具正文按授权页倒查，重复调用 ID 取最近一次", async () => {
		const { history, request, reads } = await managedHistory(false, 300);
		for (const index of [10, 159])
			history[index] = {
				type: "message",
				entryId: `tool-${index}`,
				message: {
					role: "toolResult",
					toolCallId: "repeat",
					toolName: "read",
					content: [{ type: "text", text: `data-${index}` }],
					isError: false,
					timestamp: index,
				},
			};
		expect(await request("tool.result", { toolCallId: "repeat" }, keyForPath(MANAGED_PATH))).toMatchObject({
			result: "data-159",
		});
		expect(reads).toEqual([128, 128]);
	});

	it("窗口边界的工具结果和错误归入原助手消息，翻到起点不丢历史", async () => {
		const { history, reads, page } = await managedHistory();
		const call = createAssistantMessage({ api: "openai-responses", provider: "local", model: "test" });
		call.content.push({ type: "toolCall", id: "read", name: "read", arguments: {} });
		history[99] = { type: "message", entryId: "call", message: call };
		history[100] = {
			type: "message",
			entryId: "result",
			message: {
				role: "toolResult",
				toolCallId: "read",
				toolName: "read",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: 3,
			},
		};
		history[101] = { type: "error", message: "failed", timestamp: "2026-12-23T00:00:00Z" };
		const first = await page({ limit: 38 });
		expect(first.entries[0].id).toBe("pi:entry:103");
		expect(await page({ before: first.entries[0].id, limit: 1 })).toMatchObject({
			entries: [{ id: "call", error: "failed", toolCalls: [{ result: "ok" }] }],
			hasMore: true,
		});
		expect(await page({ before: "call", limit: 110 })).toMatchObject({
			entries: toTranscript(history.slice(0, 99)),
			hasMore: false,
		});
		expect(reads).not.toContain("full");
	});

	it("非本句柄签发的位置不触发回扫，缺失 ID 时按全局位置稳定编号", async () => {
		const { history, reads, page } = await managedHistory();
		const user = { role: "user" as const, content: "question", timestamp: 1 };
		history[100] = { type: "message", message: user };
		for (const before of ["gone", "pi:entry:11", "u-1"])
			expect(await page({ before, limit: 40 })).toMatchObject({ entries: [], hasMore: false });
		expect(reads).toEqual([]);
		const first = await page({ limit: 40 });
		expect(first.entries[0].id).toBe("u-101");
		const second = await page({ before: first.entries[0].id, limit: 40 });
		expect(second.entries[0].id).toBe("pi:entry:61");
		expect(reads).not.toContain("full");
	});

	it.each(["拒绝", "撤权", "重连"])("手机向前翻页时%s，不重试全读或交付迟到回执", async (mode) => {
		const { reader, reads, page, managed, mirror, request } = await managedHistory();
		const first = await page({ limit: 40 });
		expect(first.entries[0].id).toBe("pi:entry:101");
		reads.length = 0;
		const tail = reader.readDesktopHistoryPage;
		reader.readDesktopHistoryPage = async (path, query) => {
			const rows = await tail(path, query);
			if (mode === "拒绝") throw new Error("Revoked");
			if (mode === "重连") {
				mirror.stop();
				await mirror.start();
				await request("session.list");
				return rows;
			}
			managed.readHistory = false;
			return rows;
		};
		const pending = page({ before: "pi:entry:101", limit: 40 });
		if (mode === "拒绝") await expect(pending).rejects.toThrow("Revoked");
		else await expect(pending).rejects.toMatchObject({ code: "not_found" });
		expect(reads).toEqual([expect.any(Number)]);
	});

	it("folds tools and errors across checked windows without ever reading the entire directory", async () => {
		const { runtime, request } = harness();
		const call = createAssistantMessage({ api: "openai-responses", provider: "local", model: "test" });
		call.content.push({ type: "toolCall", name: "read", id: "call", arguments: {} });
		const history: HistoryEntry[] = [
			{ type: "message", message: { role: "user", content: "question", timestamp: 1 } },
			{ type: "message", entryId: "call-entry", message: call },
			{
				type: "message",
				entryId: "result-entry",
				message: {
					role: "toolResult",
					toolName: "read",
					toolCallId: "call",
					content: [{ type: "text", text: "verified" }],
					isError: false,
					timestamp: 2,
				},
			},
			{ type: "error", entryId: "error", message: "failure", timestamp: "2026-09-22T10:00:00.000Z" },
		];
		Object.assign(runtime, {
			async readDesktopHistoryPage(_path: string, query: { limit: number; before?: string }) {
				return historyPage(history, query);
			},
			async readDesktopHistory() {
				throw new Error("Unexpected full read");
			},
			readSessionHistoryFromFile() {
				throw new Error("Unexpected file read");
			},
		});
		await request("session.list");
		const key = keyForPath(CONVERSATION_PATH);
		expect(await request("session.history", { limit: 1 }, key)).toMatchObject({
			entries: [{ id: "call-entry", error: "failure", toolCalls: [{ toolCallId: "call", result: "verified" }] }],
			hasMore: true,
		});
		history.push(
			{ type: "message", entryId: "u2", message: { role: "user", content: "next", timestamp: 2 } },
			{ type: "message", message: { role: "user", content: "latest", timestamp: 3 } },
		);
		expect(await request("session.history", { limit: 1 }, key)).toMatchObject({
			entries: [{ id: "u-6" }],
			hasMore: true,
		});
		history.push({ type: "message", entryId: "stable", message: { role: "user", content: "last", timestamp: 4 } });
		expect(await request("session.history", { limit: 1 }, key)).toMatchObject({
			entries: [{ id: "stable" }],
			hasMore: true,
		});
	});

	it("does not retry a rejected tail read through the full directory or synchronous file reader", async () => {
		const { runtime, request } = harness();
		const reads: string[] = [];
		Object.assign(runtime, {
			async readDesktopHistoryPage() {
				reads.push("tail");
				throw new Error("Revoked");
			},
			async readDesktopHistory() {
				reads.push("full");
				return [];
			},
			readSessionHistoryFromFile() {
				reads.push("file");
				return { history: [] };
			},
		});
		await request("session.list");
		await expect(request("session.history", { limit: 2 }, keyForPath(CONVERSATION_PATH))).rejects.toThrow("Revoked");
		expect(reads).toEqual(["tail"]);
	});

	it("离线手机预览和工具正文都经异步目录访问，失败不回退同步文件", async () => {
		const { mirror, request, runtime } = harness();
		let unavailable = false;
		Object.assign(runtime, {
			async readDesktopHistory(path: string) {
				expect(path).toBe(CONVERSATION_PATH);
				if (unavailable) throw new Error("unavailable");
				return [
					{
						type: "message",
						message: {
							role: "toolResult",
							toolCallId: "op",
							toolName: "read",
							content: [{ type: "text", text: "verified" }],
							isError: false,
							timestamp: 5,
						},
					},
				];
			},
			readSessionHistoryFromFile() {
				throw new Error("untrusted fallback");
			},
		});
		await mirror.start();
		try {
			await request("session.list");
			const key = keyForPath(CONVERSATION_PATH);
			expect(await request("tool.result", { toolCallId: "op" }, key)).toMatchObject({ result: "verified" });
			unavailable = true;
			await expect(request("session.history", {}, key)).rejects.toThrow("unavailable");
		} finally {
			mirror.stop();
		}
	});

	it("answers tool.result with the whole result that history only previews", async () => {
		const { mirror, request, runtime } = harness();
		await mirror.start();
		await request("session.list");
		const key = keyForPath(CONVERSATION_PATH);
		await request("session.open", undefined, key);
		const text = JSON.stringify({ results: Array.from({ length: 100 }, (_, id) => ({ id, name: `小区 ${id}` })) });
		runtime.messages.set("rt-chat", [
			{
				role: "toolResult",
				toolCallId: "t1",
				toolName: "jsk_focus_parcels",
				content: [{ type: "text", text }],
				isError: false,
				timestamp: 5,
			} as Message,
		]);

		expect(await request("tool.result", { toolCallId: "t1" }, key)).toEqual({
			toolCallId: "t1",
			toolName: "jsk_focus_parcels",
			result: text,
			isError: false,
		});
		await expect(request("tool.result", { toolCallId: "t9" }, key)).rejects.toMatchObject({ code: "not_found" });
		await expect(request("tool.result", {}, key)).rejects.toMatchObject({ code: "invalid_frame" });
		await expect(request("tool.result", { toolCallId: "t1" }, "unknown")).rejects.toMatchObject({
			code: "not_found",
		});
		mirror.stop();
	});

	it("creates a session in the conversation root by default and returns its summary", async () => {
		const { mirror, request } = harness();
		await mirror.start();
		const created = (await request("session.create")) as { session: { id: string; projectName: string } };
		expect(created.session.projectName).toBe("对话");
		expect(created.session.id).toMatch(/^[0-9a-f]{24}$/);
		mirror.stop();
	});

	it("受管历史可读但不可恢复时，不尝试交互式打开；已有旁观订阅不因此获得发送权", async () => {
		const h = await managedPrompt();
		h.runtime.setRunning(MANAGED_PATH, "work", true);
		await h.request("session.open", undefined, h.key);
		expect(h.mirror.diagnostics().liveSessionCount).toBe(1);
		h.managed.resume = false;
		h.managed.onOpen = async () => {
			throw new Error("Unexpected interactive open");
		};
		await expect(h.send("read-only")).rejects.toMatchObject({ code: "not_found" });
		for (const method of [
			"model.list",
			"session.configure",
			"session.upload",
			"session.rename",
			"session.delete",
		] as const) {
			await expect(
				h.request(method, { title: "changed", thinkingLevel: "low", kind: "file", data: "YQ==" }, h.key),
			).rejects.toMatchObject({ code: "not_found" });
		}
		expect([h.opened, h.uploads, h.runtime.settings]).toEqual([[], [], []]);
		h.runtime.setRunning(MANAGED_PATH, "work", false);
		h.runtime.emit("work", { type: "session.lifecycle", phase: "agent_end", turnId: "desktop" });
		await Promise.resolve();
		expect(h.mirror.diagnostics().liveSessionCount).toBe(0);
		expect(h.prompts).toEqual([]);
	});

	it("受管会话首发和续问都通过原交互配置，拒绝时不得借用上次固定订阅", async () => {
		const h = await managedPrompt();
		expect(await h.send("first")).toEqual({ accepted: true });
		h.runtime.messages.set("work", [{ role: "user", content: "first", timestamp: 1 }]);
		h.runtime.emit("work", { type: "session.lifecycle", phase: "agent_start", turnId: "first" });
		h.runtime.emit("work", { type: "session.lifecycle", phase: "agent_end", turnId: "first" });
		h.managed.onOpen = async () => {
			throw new Error("Unsupported Desktop session binding");
		};
		await expect(h.send("denied")).rejects.toThrow("Unsupported Desktop session binding");
		h.managed.onOpen = undefined;
		expect(await h.send("follow up")).toEqual({ accepted: true });
		expect(h.prompts).toEqual([
			{ sessionId: "work", text: "first" },
			{ sessionId: "work", text: "follow up" },
		]);
		expect(h.emitted.filter(({ name }) => name === "session.message").map(({ payload }) => payload)).toMatchObject([
			{ kind: "user", text: "first" },
			{ kind: "turn_end" },
			{ kind: "user", text: "follow up" },
		]);
	});

	it.each(["换会话", "撤权", "项目移除", "换目录项", "断连重建"])(
		"受管交互打开期间%s，拒绝派发和订阅",
		async (change) => {
			const h = await managedPrompt();
			h.managed.onOpen = async (session) => {
				if (change === "换会话") {
					session.sessionId = "other";
					h.runtime.paths.set("other", MANAGED_PATH);
				} else if (change === "撤权") h.managed.resume = false;
				else if (change === "项目移除") h.managed.activeProject = false;
				else if (change === "换目录项") h.managed.id = "replacement";
				else {
					h.mirror.stop();
					await h.mirror.start();
					await h.request("session.list");
				}
			};
			await expect(h.send("withdrawn")).rejects.toMatchObject({ code: "not_found" });
			expect(h.prompts).toEqual([]);
			expect(h.mirror.diagnostics().liveSessionCount).toBe(0);
			expect(h.emitted).toEqual([]);
		},
	);

	it.each(["撤销读取", "撤销恢复", "项目移除", "换目录项", "桌面抢先开始"])(
		"受管发送在广播期间%s，最后派发前重新核验",
		async (change) => {
			const h = await managedPrompt((name) => {
				if (name !== "session.state") return;
				if (change === "撤销读取") h.managed.readHistory = false;
				else if (change === "撤销恢复") h.managed.resume = false;
				else if (change === "项目移除") h.managed.activeProject = false;
				else if (change === "换目录项") h.managed.id = "replacement";
				else h.runtime.streaming.add("work");
			});
			await expect(h.send("withdrawn")).rejects.toMatchObject({
				code: change === "桌面抢先开始" ? "busy" : "not_found",
			});
			expect(h.prompts).toEqual([]);
		},
	);

	it("最后一次精确查权期间归档项目，不能再使用查询前的活动项目列表", async () => {
		const h = await managedPrompt((name) => {
			if (name === "session.state")
				h.managed.onAccess = async () => {
					h.managed.activeProject = false;
				};
		});
		await expect(h.send("withdrawn")).rejects.toMatchObject({ code: "not_found" });
		expect(h.prompts).toEqual([]);
	});

	it("用户消息广播期间撤销交互权，不宣告新轮次运行中", async () => {
		const h = await managedPrompt((name) => {
			if (name === "session.message") h.managed.resume = false;
		});
		await expect(h.send("withdrawn")).rejects.toMatchObject({ code: "not_found" });
		expect(h.emitted.map(({ name }) => name)).toEqual(["session.message"]);
		expect(h.prompts).toEqual([]);
	});

	it("同一镜像仍在线时，原设备链路在广播中断开不能继续提交", async () => {
		let attached = true;
		const h = await managedPrompt((name) => {
			if (name === "session.message") attached = false;
		});
		const frame = {
			type: "request" as const,
			method: "session.prompt" as const,
			sessionId: h.key,
			requestId: "old",
			payload: { text: "old" },
		};
		await expect(h.mirror.handleRequest(frame, () => attached)).rejects.toMatchObject({ code: "unauthorized" });
		expect(h.prompts).toEqual([]);
		expect(h.emitted.map(({ name }) => name)).toEqual(["session.message"]);
		expect(await h.send("new")).toEqual({ accepted: true });
		expect(h.prompts).toEqual([{ sessionId: "work", text: "new" }]);
	});

	it("手机草稿键来自配对身份和业务 UUID，不能用传输 ID 或消息字段代替", async () => {
		const h = await managedPrompt();
		const submissionId = "172c049f-5293-432f-83b5-99a308b94e47";
		const send = (device?: string, id: unknown = submissionId, requestId = "request") =>
			h.mirror.handleRequest(
				{
					type: "request",
					requestId,
					sessionId: h.key,
					method: "session.prompt",
					payload: { submissionId: id, text: "same", messageId: "forged", pairingId: "fake" },
				},
				() => true,
				device,
			);
		await expect(send()).rejects.toMatchObject({ code: "unauthorized" });
		for (const invalid of [null, "", 123, "pi:turn:1", `${submissionId}x`])
			await expect(send("phone", invalid)).rejects.toMatchObject({ code: "invalid_frame" });
		expect(h.prompts).toEqual([]);
		await send("phone");
		await send("phone", submissionId.toUpperCase(), "new");
		await send("second");
		const ids = h.prompts.map((p) => p.messageId);
		expect(ids[0]).toMatch(/^mobile:[0-9a-f]{64}$/);
		expect(ids[1]).toBe(ids[0]);
		expect(ids[2]).not.toBe(ids[0]);
	});

	it("带草稿键的重试也要重验原链路与交互权，拒绝时不广播", async () => {
		const h = await managedPrompt();
		let online = true;
		const send = (attachments?: string[]) =>
			h.mirror.handleRequest(
				{
					type: "request",
					requestId: "r",
					sessionId: h.key,
					method: "session.prompt",
					payload: { text: "draft", submissionId: "172c049f-5293-432f-83b5-99a308b94e47", attachments },
				},
				() => online,
				"phone",
			);
		await expect(send(["upload"])).rejects.toMatchObject({ code: "invalid_frame" });
		h.managed.onOpen = async () => {
			online = false;
		};
		await expect(send()).rejects.toMatchObject({ code: "unauthorized" });
		online = true;
		h.managed.onOpen = async () => {
			h.managed.resume = false;
		};
		await expect(send()).rejects.toMatchObject({ code: "not_found" });
		expect(h.prompts).toEqual([]);
		expect(h.emitted).toEqual([]);
	});

	it("两个手机请求同时发送到同一空闲受管会话，只接受一个；原请求完成后才允许续问", async () => {
		const h = await managedPrompt();
		let finish!: () => void;
		h.managed.onPrompt = () =>
			new Promise<void>((resolve) => {
				finish = resolve;
			});
		try {
			const first = h.send("same");
			const competing = h.send("same").catch((error) => error);
			expect(await first).toEqual({ accepted: true });
			expect(await competing).toMatchObject({ code: "busy" });
			await expect(h.send("again")).rejects.toMatchObject({ code: "busy" });
			expect(h.prompts).toEqual([{ sessionId: "work", text: "same" }]);
		} finally {
			finish?.();
		}
		await new Promise<void>((resolve) => setImmediate(resolve));
		h.managed.onPrompt = undefined;
		expect(await h.send("next")).toEqual({ accepted: true });
		expect(h.prompts.map(({ text }) => text)).toEqual(["same", "next"]);
	});

	it.each(["session.message", "session.state"] as const)(
		"%s 广播期间断连，未派发的请求不能在下一代执行",
		async (boundary) => {
			let interrupted = false;
			const { mirror, request, prompts, emitted } = harness({
				onEmit(name) {
					if (name !== boundary || interrupted) return;
					interrupted = true;
					mirror.stop();
					void mirror.start();
				},
			});
			await mirror.start();
			await request("session.list");
			const key = keyForPath(PROJECT_PATH);
			const result = await request("session.prompt", { text: "withdrawn" }, key).catch((error) => error);
			expect(prompts).toEqual([]);
			expect(result).toMatchObject({ code: "not_found" });
			expect(emitted.at(-1)?.name).toBe(boundary);
			await request("session.list");
			await request("session.prompt", { text: "fresh" }, key);
			expect(prompts).toEqual([{ sessionId: "rt-work", text: "fresh" }]);
			mirror.stop();
		},
	);

	it("问题广播时断连，重连后不推送上一代等待提示，仍可按原问题回答", async () => {
		let interrupted = false;
		const { mirror, request, broker, emitted, runtime } = harness({
			onEmit(name) {
				if (name !== "session.input" || interrupted) return;
				interrupted = true;
				mirror.stop();
				void mirror.start();
			},
		});
		await mirror.start();
		await request("session.list");
		broker.setInteractiveHandler(() => new Promise(() => undefined));
		runtime.running.add(PROJECT_PATH);
		const pending = broker.handle({
			requestId: "q-live",
			sessionId: "rt-work",
			questions: [{ question: "确认?", header: "确认", options: [{ label: "是", description: "" }] }],
		});
		try {
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(emitted.map((event) => event.name)).toEqual(["session.input"]);
			await request("session.list");
			await request(
				"session.respond",
				{ requestId: "q-live", cancelled: true, answers: [] },
				keyForPath(PROJECT_PATH),
			);
			await expect(pending).resolves.toMatchObject({ cancelled: true });
		} finally {
			broker.answer("q-live", { cancelled: true, answers: [] });
			mirror.stop();
		}
	});

	it.each(["tail", "history", "tool", "upload"])("同键重连后拒绝旧镜像迟到的 %s 回执", async (kind) => {
		let release!: () => void;
		let enter!: () => void;
		const barrier = new Promise<void>((resolve) => {
			release = resolve;
		});
		const entered = new Promise<void>((resolve) => {
			enter = resolve;
		});
		const delay = async () => {
			enter();
			await barrier;
		};
		const { mirror, request, runtime } = harness({ beforeUpload: delay });
		let fullReads = 0;
		Object.assign(runtime, {
			async readDesktopHistory() {
				fullReads++;
				throw new Error("Unexpected full read");
			},
			async readDesktopHistoryPage(_path: string, query: { limit: number; before?: string }) {
				await delay();
				return historyPage(
					[
						{
							type: "message",
							message: {
								role: "toolResult",
								toolName: "read",
								toolCallId: "op",
								content: [{ type: "text", text: "previous" }],
								isError: false,
								timestamp: 1,
							},
						},
					],
					query,
				);
			},
		});
		await mirror.start();
		await request("session.list");
		const key = keyForPath(PROJECT_PATH);
		const pending =
			kind === "upload"
				? request("session.upload", { kind: "file", name: "notes.txt", data: "YQ==" }, key)
				: kind === "tool"
					? request("tool.result", { toolCallId: "op" }, key)
					: request("session.history", kind === "tail" ? { limit: 1 } : {}, key);
		await entered;
		mirror.stop();
		await mirror.start();
		await request("session.list");
		release();
		await expect(pending).rejects.toMatchObject({ code: "not_found" });
		if (kind === "tail") expect(fullReads).toBe(0);
		expect(await request("tool.result", { toolCallId: "op" }, key)).toMatchObject({ result: "previous" });
		mirror.stop();
	});

	it("旁观结束后原会话仍在桌面打开，不能对空闲会话报告中止成功", async () => {
		const { mirror, runtime, request } = harness();
		await mirror.start();
		await request("session.list");
		runtime.setRunning(PROJECT_PATH, "rt-work", true);
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(mirror.diagnostics().liveSessionCount).toBe(1);
		runtime.setRunning(PROJECT_PATH, "rt-work", false);
		runtime.emit("rt-work", { type: "session.lifecycle", phase: "agent_end", turnId: "done" });
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(mirror.diagnostics().liveSessionCount).toBe(0);
		await expect(request("session.abort", undefined, keyForPath(PROJECT_PATH))).rejects.toMatchObject({
			code: "not_found",
		});
		expect(runtime.aborted).toEqual([]);
		mirror.stop();
	});

	it("会话创建回执在断连后到达，不在下一代恢复订阅", async () => {
		let release!: () => void;
		const barrier = new Promise<void>((resolve) => {
			release = resolve;
		});
		let enter!: () => void;
		const entered = new Promise<void>((resolve) => {
			enter = resolve;
		});
		const { mirror, request, runtime } = harness({
			beforeCreate: async () => {
				enter();
				await barrier;
			},
		});
		await mirror.start();
		const creating = request("session.create");
		await entered;
		mirror.stop();
		await mirror.start();
		release();
		await expect(creating).rejects.toMatchObject({ code: "not_found" });
		expect(mirror.diagnostics().liveSessionCount).toBe(0);
		expect(runtime.handlers.get("rt-new")?.size ?? 0).toBe(0);
		mirror.stop();
	});

	it("目录只读且并未订阅活动轮次时，不返回已中止的假回执", async () => {
		const { mirror, request, runtime } = harness();
		await mirror.start();
		await request("session.list");
		await expect(request("session.abort", undefined, keyForPath(PROJECT_PATH))).rejects.toMatchObject({
			code: "not_found",
		});
		expect(runtime.aborted).toEqual([]);
		mirror.stop();
	});

	it("旧镜像的目录迟到不能在下一代重新登记会话或恢复订阅", async () => {
		let release!: () => void;
		const barrier = new Promise<void>((resolve) => {
			release = resolve;
		});
		let enter!: () => void;
		const entered = new Promise<void>((resolve) => {
			enter = resolve;
		});
		const { runtime, mirror, request } = harness({
			beforeList: async (cwd) => {
				if (cwd === PROJECT_CWD) {
					enter();
					await barrier;
				}
			},
		});
		runtime.running.add(PROJECT_PATH);
		const first = mirror.start();
		await entered;
		mirror.stop();
		runtime.running.clear();
		await mirror.start();
		release();
		await first;
		expect(mirror.diagnostics().liveSessionCount).toBe(0);
		await expect(request("session.history", {}, keyForPath(PROJECT_PATH))).rejects.toMatchObject({
			code: "not_found",
		});
		await request("session.list");
		await expect(request("session.history", {}, keyForPath(PROJECT_PATH))).resolves.toMatchObject({ entries: [] });
		mirror.stop();
	});

	it("会话路径变化后旧镜像句柄不再读取活动正文、发消息或中止新路径", async () => {
		const { mirror, request, runtime, prompts } = harness();
		await mirror.start();
		await request("session.list");
		const key = keyForPath(PROJECT_PATH);
		await request("session.open", undefined, key);
		runtime.paths.set("rt-work", CONVERSATION_PATH);
		runtime.messages.set("rt-work", [{ role: "user", content: "different-path", timestamp: 5 }]);
		for (const method of ["session.history", "session.prompt", "session.abort"] as const) {
			await expect(request(method, { text: "late" }, key)).rejects.toMatchObject({ code: "not_found" });
		}
		expect(prompts).toEqual([]);
		expect(runtime.aborted).toEqual([]);
		mirror.stop();
	});

	it("受管问答仅经原会话交付，错误请求不消耗，已配对设备回答一次后同步收起", async () => {
		const h = await managedQuestion();
		const pending = h.ask();
		await expect
			.poll(() => h.emitted.filter((e) => e.name === "session.state"))
			.toMatchObject([
				{ sessionId: h.key, payload: { status: "waiting_input", pendingQuestion: { requestId: h.requestId } } },
			]);
		expect(h.emitted[0]).toMatchObject({
			name: "session.input",
			sessionId: h.key,
			payload: { kind: "question", request: { requestId: h.requestId, questions: [{ question: "选择范围？" }] } },
		});
		await expect(h.request("session.open", undefined, h.key)).resolves.toMatchObject({
			state: { pendingQuestion: { requestId: h.requestId } },
		});
		await expect(h.phone.respond(h.payload, keyForPath(CONVERSATION_PATH))).rejects.toMatchObject({
			code: "not_found",
		});
		await expect(h.phone.respond({ ...h.payload, requestId: "other" })).rejects.toMatchObject({ code: "not_found" });
		await expect(h.phone.respond({ ...h.payload, answers: "malformed" })).rejects.toMatchObject({
			code: "invalid_frame",
		});
		for (const answers of [
			[{ question: "其他题目", answers: ["局部"] }],
			[{ question: "选择范围？", answers: ["全部", "局部"] }],
			[],
		]) {
			await expect(h.phone.respond({ ...h.payload, answers })).rejects.toMatchObject({ code: "invalid_frame" });
			expect(h.broker.listPendingQuestions()).toHaveLength(1);
		}
		await expect(h.phone.respond()).resolves.toEqual({ responded: true });
		await expect(pending).resolves.toEqual(h.answer);
		expect(h.broker.listPendingQuestions()).toEqual([]);
		await expect(h.phone.respond()).rejects.toMatchObject({ code: "not_found" });
		expect(h.emitted).toContainEqual({
			name: "session.input",
			sessionId: h.key,
			payload: { kind: "resolved", requestId: h.requestId },
		});
		expect(h.prompts).toEqual([]);
	});

	it.each(["只读", "权限查询期间断线", "项目移除", "目录换代", "取消"])(
		"受管问答%s不能接受迟到回答",
		async (change) => {
			const h = await managedQuestion();
			const pending = h.ask();
			await expect.poll(() => h.emitted.at(-1)?.payload).toMatchObject({ status: "waiting_input" });
			h.managed.onAccess = async () => {
				if (change === "只读") h.managed.resume = false;
				if (change === "权限查询期间断线") h.phone.online = false;
				if (change === "项目移除") h.managed.activeProject = false;
				if (change === "目录换代") h.managed.id = "changed";
				if (change === "取消") h.controller.abort();
			};
			await expect(h.phone.respond()).rejects.toMatchObject({
				code: change === "权限查询期间断线" ? "unauthorized" : "not_found",
			});
			if (change !== "取消") expect(h.broker.listPendingQuestions()).toMatchObject([{ requestId: h.requestId }]);
			h.controller.abort();
			await expect(pending).resolves.toEqual({ cancelled: true, answers: [] });
			await expect(h.phone.respond()).rejects.toMatchObject({ code: "not_found" });
		},
	);

	it("受管问答撤销读取后不向旧订阅广播问题或随用量重发", async () => {
		const h = await managedQuestion();
		h.managed.readHistory = false;
		const pending = h.ask();
		h.runtime.emit("work", { type: "usage.update", contextPercent: 20 });
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(JSON.stringify(h.emitted)).not.toContain(h.requestId);
		h.controller.abort();
		await expect(pending).resolves.toMatchObject({ cancelled: true });
	});

	it("只允许原会话回答其待处理问题，错误路径不消耗问题", async () => {
		const { mirror, request, broker, runtime } = harness();
		runtime.running.add(PROJECT_PATH);
		await mirror.start();
		await request("session.list");
		broker.setInteractiveHandler(() => new Promise(() => undefined));
		const pending = broker.handle({
			requestId: "q-bound",
			sessionId: "rt-work",
			questions: [{ question: "确认?", header: "确认", options: [{ label: "是", description: "" }] }],
		});
		const payload = { requestId: "q-bound", cancelled: true, answers: [] };
		try {
			await expect(request("session.respond", payload, keyForPath(CONVERSATION_PATH))).rejects.toMatchObject({
				code: "not_found",
			});
			await expect(request("session.respond", payload, keyForPath(PROJECT_PATH))).resolves.toEqual({
				responded: true,
			});
			await expect(pending).resolves.toMatchObject({ cancelled: true });
		} finally {
			broker.answer("q-bound", { cancelled: true, answers: [] });
			mirror.stop();
		}
	});

	it("受管会话固定订阅不能把中止和失败改报成功，下一轮仍正常结束", async () => {
		const { mirror, request, runtime, emitted } = harness();
		await mirror.start();
		await request("session.list");
		await request("session.prompt", { text: "accepted" }, keyForPath(PROJECT_PATH));
		emitted.length = 0;
		for (const turnId of ["cancel", "failure", "success"]) {
			runtime.emit("rt-work", { type: "session.lifecycle", phase: "agent_start", turnId });
			if (turnId === "cancel") runtime.emit("rt-work", { type: "session.lifecycle", phase: "aborted", turnId });
			if (turnId === "failure")
				runtime.emit("rt-work", {
					type: "error",
					turnId,
					error: { code: "INTERNAL_ERROR", message: "failed", retryable: false, origin: "runtime" },
				});
			runtime.emit("rt-work", { type: "session.lifecycle", phase: "agent_end", turnId });
		}
		expect(emitted.filter((e) => e.name === "session.message").map((e) => e.payload)).toMatchObject(
			Array.from({ length: 3 }, () => ({ kind: "turn_end" })),
		);
		expect(emitted.filter((e) => e.name === "session.state").map((e) => e.payload)).toMatchObject(
			["running", "aborted", "running", "error", "running", "completed"].map((status) => ({ status })),
		);
		mirror.stop();
	});

	it("旁观退订等待同步终帧，同拍新轮不丢失订阅", async () => {
		const { mirror, request, runtime, emitted } = harness();
		await mirror.start();
		await request("session.list");
		runtime.setRunning(PROJECT_PATH, "rt-work", true);
		await new Promise<void>((resolve) => setImmediate(resolve));
		for (const turnId of ["one", "two"]) {
			runtime.setRunning(PROJECT_PATH, "rt-work", false);
			runtime.emit("rt-work", { type: "session.lifecycle", phase: "agent_end", turnId });
			if (turnId === "one") {
				runtime.setRunning(PROJECT_PATH, "rt-work", true);
				runtime.emit("rt-work", { type: "session.lifecycle", phase: "agent_start", turnId: "two" });
				runtime.emit("rt-work", { type: "session.lifecycle", phase: "aborted", turnId: "one" });
				runtime.emit("rt-work", {
					type: "conversation.turn.failed",
					turnId: "one",
					error: { code: "INTERNAL_ERROR", message: "old", retryable: false, origin: "runtime" },
				});
			}
			await new Promise<void>((resolve) => setImmediate(resolve));
		}
		expect(emitted.filter((e) => e.name === "session.message").map((e) => e.payload)).toMatchObject([
			{ kind: "turn_end" },
			{ kind: "turn_end" },
		]);
		expect(emitted.filter((e) => e.name === "session.state").map((e) => e.payload)).toMatchObject(
			["running", "completed", "running", "completed"].map((status) => ({ status })),
		);
		expect(mirror.diagnostics().liveSessionCount).toBe(0);
		mirror.stop();
	});

	it("stops cleanly and no longer reacts to runtime events", async () => {
		const { mirror, request, runtime, emitted } = harness();
		await mirror.start();
		await request("session.list");
		await request("session.prompt", { text: "start" }, keyForPath(CONVERSATION_PATH));
		expect(mirror.diagnostics().liveSessionCount).toBe(1);
		mirror.stop();
		emitted.length = 0;
		runtime.emit("rt-chat", { channel: "assistant", type: "text_delta", contentIndex: 0, delta: "late" } as never);
		runtime.setRunning(PROJECT_PATH, "rt-work", true);
		await flush();
		expect(emitted).toEqual([]);
	});
});
