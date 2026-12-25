import { randomUUID } from "node:crypto";
import { type Api, getModelReasoningPreset, type Message, type Model } from "@tengen/ai";
import type { CodingAgentQuestionFunctionRequest } from "@tengen/coding-agent/function-extensions";
import type {
	RemoteDeviceStatus,
	RemoteDiagnosticsSnapshot,
	RemoteEventName,
	RemoteMessageEvent,
	RemoteModelOption,
	RemoteProjectSummary,
	RemoteRequest,
	RemoteResponsePayloads,
	RemoteSessionState,
	RemoteSessionSummary,
	RemoteSkillOption,
	RemoteToolEvent,
	RemoteUploadKind,
} from "@tengen/remote-control";
import { REMOTE_MAX_UPLOAD_BYTES, readPromptSubmissionId, sha256Hex } from "@tengen/remote-control";
import type {
	HistoryEntry,
	PromptAttachmentRef,
	PromptRequest,
	SessionEvent,
	SessionStateSnapshot,
	SettingsPatch,
} from "@tengen/runtime-core";
import { matchesDurableQuestionReply } from "@tengen/runtime-node/durable";
import { prepareInputPrompt } from "../../renderer/shared/lib/input-tokens/prepare.js";
import type { DesktopSessionHistoryInfo } from "../../shared/session-access.js";
import type { MobileApprovalOffer } from "../agent-runtime/durable-approvals.js";
import type {
	DesktopConversationService,
	DesktopConversationSession,
} from "../conversations/desktop-conversation-service.js";
import type { DesktopSessionCommands } from "../conversations/desktop-session-commands.js";
import type { DesktopUserQuestionBroker } from "../conversations/user-question-broker.js";
import { getAppLogger } from "../logger.js";
import { type RemoteActionHost, runRemoteAction } from "./remote-actions.js";
import { RemoteOperationError } from "./remote-error-mapping.js";
import { type ApprovalLink, type ApprovalOrigin, RemoteFileApprovals } from "./remote-file-approval.js";
import type { RemoteFiles } from "./remote-files.js";
import {
	canPageTranscriptTail,
	describe,
	findToolResult,
	keyForPath,
	lastUserTimestamp,
	modelLabel,
	pageTranscript,
	preview,
	previousUserTimestamp,
	readQuestionResult,
	safeErrorMessage,
	textOf,
	toRemoteQuestion,
	toTranscript,
	transcriptPageLimit,
} from "./remote-transcript.js";

export interface RemoteMirrorRuntime {
	delegateMobileApproval?(
		sessionId: string,
		turnId: string,
		pairing: string,
		offer: MobileApprovalOffer,
	): (() => void) | undefined;
	getState(sessionId: string): SessionStateSnapshot;
	subscribe(sessionId: string, handler: (event: SessionEvent) => void): () => void;
	getMessages(sessionId: string): Message[];
	getFullHistory(sessionId: string): HistoryEntry[];
	readSessionHistoryFromFile(path: string): { history: HistoryEntry[] };
	readDesktopHistory?(path: string): Promise<HistoryEntry[]>;
	readDesktopHistoryTail?(path: string, limit: number): Promise<readonly HistoryEntry[] | undefined>;
	getRunningSessionPaths(): string[];
	onRunningChanged(handler: (sessionPath: string, running: boolean, sessionId?: string) => void): () => void;
	getSessionPath(sessionId: string): string | undefined;
	abort(sessionId: string): Promise<void>;
	readSessionAvailableModels(sessionId: string): readonly Model<Api>[];
	updateSettings(sessionId: string, patch: SettingsPatch): Promise<void>;
}

/** Writes an attachment the phone uploaded and returns its absolute path. */
export type RemoteUploadWriter = (
	sessionKey: string,
	upload: { kind: RemoteUploadKind; name: string; mimeType: string; bytes: Buffer },
) => Promise<string>;

export type RemoteMirrorConversations = Pick<
	DesktopConversationService,
	"listSessions" | "openSession" | "createSession" | "promptInteractiveSession"
> &
	Partial<Pick<DesktopConversationService, "resolveSessionAccess">>;

export type RemoteMirrorQuestions = Pick<
	DesktopUserQuestionBroker,
	"listPendingQuestions" | "answer" | "onQuestionAsked" | "onQuestionResolved"
>;

/** The desktop's session pins (sidebar 置顶), shared with the phone. */
export interface RemoteMirrorPins {
	list(): ReadonlyMap<string, number>;
	set(sessionPath: string, pinned: boolean): void;
	onChanged(listener: () => void): () => void;
}

export interface RemoteMirrorProject {
	readonly cwd: string;
	readonly name: string;
}

export interface DesktopRemoteMirrorOptions {
	readonly runtime: RemoteMirrorRuntime;
	readonly conversations: RemoteMirrorConversations;
	readonly questions: RemoteMirrorQuestions;
	readonly listProjects: () => Promise<readonly RemoteMirrorProject[]>;
	/** Skills for the composer's picker; `cwd` is a known project, or undefined for global ones. */
	readonly listSkills: (cwd: string | undefined) => Promise<readonly RemoteSkillOption[]>;
	readonly conversationCwd: string;
	readonly conversationLabel: string;
	readonly isConversationCwd: (cwd: string) => boolean;
	readonly emit: (name: RemoteEventName, payload?: unknown, sessionId?: string) => Promise<void>;
	readonly deviceStatus: () => RemoteDeviceStatus;
	readonly saveUpload: RemoteUploadWriter;
	/** Lists and reads files for the phone, relative to a session's working directory (ADR-0139). */
	readonly files: Pick<RemoteFiles, "list" | "stat" | "read">;
	/** Rename and delete exactly as the sidebar does, cleanup included. */
	readonly sessionCommands: Pick<DesktopSessionCommands, "rename" | "delete">;
	readonly pins: RemoteMirrorPins;
	/** Sessions were created, renamed or deleted on the desktop. */
	readonly onCatalogChanged?: (listener: () => void) => () => void;
	readonly hardware?: () => { cpu?: string; ram?: string };
	/** Plugin actions offered to phones (`action.run`); absent where the App Action system is not up. */
	readonly actions?: RemoteActionHost;
	/** Streamed text is batched at this interval so a long answer costs tens of frames, not thousands. */
	readonly coalesceMs?: number;
	readonly listRefreshMs?: number;
	readonly now?: () => number;
}

interface SessionHandle {
	readonly key: string;
	path: string;
	cwd: string;
	projectCwd: string;
	projectName: string;
	catalogId?: string;
	sessionId?: string;
}

interface TrackedSession {
	readonly handle: SessionHandle;
	sessionId: string;
	unsubscribe: () => void;
	assistantBuffer: string;
	thinkingBuffer: string;
	flushTimer?: ReturnType<typeof setTimeout>;
	/** Text already delivered for the current turn; the assistant `done` event only sends the remainder. */
	observedText: string;
	/** Prompt text this mirror sent itself, so `agent_start` does not echo it a second time. */
	pendingUserText?: string;
	turnId?: string;
	failure?: RemoteSessionState["error"];
	ended?: boolean;
	lastUserTimestamp: number;
	/** Keep tracking after the turn ends because a phone explicitly opened it. */
	pinned: boolean;
}

interface PendingUpload {
	readonly sessionKey: string;
	readonly ref: PromptAttachmentRef;
	readonly at: number;
}

const log = getAppLogger("remote-mirror");
const MAX_LIST = 80;
// 受管目录允许的最大尾窗，覆盖手机默认 40 条一页的最近三页。
const MANAGED_HISTORY_TAIL = 128;
/** An upload the phone never referenced in a prompt is forgotten after this long. */
const UPLOAD_TTL_MS = 30 * 60 * 1000;
const MAX_PENDING_UPLOADS = 32;
const MAX_TITLE_LENGTH = 200;

/**
 * Presents the desktop's conversations to paired phones as a live mirror:
 * the same runtime sessions the desktop window shows, every project's
 * history, turns started from either side, and questions either side may
 * answer. It exists only while at least one phone is online; `stop()`
 * unhooks everything so an idle desktop pays nothing for it.
 */
export class DesktopRemoteMirror {
	private readonly handles = new Map<string, SessionHandle>();
	private readonly handlesByPath = new Map<string, SessionHandle>();
	private readonly tracked = new Map<string, TrackedSession>();
	// 交互准入、广播及 Runtime 标记运行前仍可能收到第二个请求。锁定原句柄，不阻塞重连后的新句柄。
	private readonly sending = new WeakSet<SessionHandle>();
	private readonly fileApprovals = new RemoteFileApprovals();
	private readonly uploads = new Map<string, PendingUpload>();
	private readonly unsubscribes: Array<() => void> = [];
	private listTimer: ReturnType<typeof setTimeout> | undefined;
	private summariesCache: { at: number; sessions: RemoteSessionSummary[] } | undefined;
	private readonly coalesceMs: number;
	private readonly listRefreshMs: number;
	private readonly now: () => number;
	private started = false;
	private generation = 0;

	constructor(private readonly options: DesktopRemoteMirrorOptions) {
		this.coalesceMs = options.coalesceMs ?? 80;
		this.listRefreshMs = options.listRefreshMs ?? 750;
		this.now = options.now ?? Date.now;
	}

	async start(): Promise<void> {
		if (this.started) return;
		this.started = true;
		this.unsubscribes.push(
			this.options.runtime.onRunningChanged((sessionPath, running, sessionId) => {
				void this.handleRunningChanged(sessionPath, running, sessionId);
			}),
			this.options.questions.onQuestionAsked((request) => void this.handleQuestionAsked(request)),
			this.options.questions.onQuestionResolved(({ requestId, sessionId }) => {
				void this.handleQuestionResolved(requestId, sessionId);
			}),
			// Pins, renames and deletes made on the desktop reach the phone's list too.
			this.options.pins.onChanged(() => this.scheduleListRefresh()),
			this.options.onCatalogChanged?.(() => this.scheduleListRefresh()) ?? (() => undefined),
		);
		// 中途连接只旁观已有写者，不借交互式重开创建第二个会话。
		const generation = this.generation;
		for (const path of this.options.runtime.getRunningSessionPaths()) {
			try {
				const handle = await this.handleForPath(path);
				if (this.generation !== generation) return;
				if (!handle || !this.options.runtime.getRunningSessionPaths().includes(path)) continue;
				await this.followRunning(handle);
			} catch (error) {
				log.debug("remote mirror could not attach to a running session", { error: describe(error) });
			}
		}
	}

	stop(): void {
		if (!this.started) return;
		this.started = false;
		this.generation++;
		for (const unsubscribe of this.unsubscribes.splice(0)) unsubscribe();
		for (const tracked of this.tracked.values()) this.untrack(tracked, false);
		this.fileApprovals.clear();
		this.tracked.clear();
		this.handles.clear();
		this.handlesByPath.clear();
		this.uploads.clear();
		if (this.listTimer) clearTimeout(this.listTimer);
		this.listTimer = undefined;
		this.summariesCache = undefined;
	}

	async handleRequest(
		request: RemoteRequest,
		currentLink?: () => boolean,
		pairingScope?: string,
		link?: ApprovalLink,
	): Promise<unknown> {
		const origin =
			currentLink && pairingScope && link ? { current: currentLink, pairing: pairingScope, link } : undefined;
		switch (request.method) {
			case "project.list":
				return { projects: await this.listProjects() };
			case "session.list": {
				const payload = asRecord(request.payload);
				const projectCwd = typeof payload.projectCwd === "string" ? payload.projectCwd : undefined;
				const limit = typeof payload.limit === "number" ? Math.max(1, Math.min(MAX_LIST, payload.limit)) : MAX_LIST;
				const sessions = await this.listSessions();
				return { sessions: sessions.filter((s) => !projectCwd || s.projectCwd === projectCwd).slice(0, limit) };
			}
			case "session.create": {
				const payload = asRecord(request.payload);
				const projectCwd =
					typeof payload.projectCwd === "string" && payload.projectCwd ? payload.projectCwd : undefined;
				return { session: await this.createSession(projectCwd) };
			}
			case "session.open": {
				const handle = this.requireHandle(request.sessionId);
				if (!handle.path.toLowerCase().endsWith(".jsonl")) return this.openManagedHistory(handle, origin);
				await this.ensureOpen(handle, true);
				return { session: await this.summaryFor(handle), state: this.stateFor(handle) };
			}
			case "session.history": {
				const handle = this.requireHandle(request.sessionId);
				const payload = asRecord(request.payload);
				const page = pageTranscript(toTranscript(await this.historyFor(handle, payload)), payload);
				return { entries: page.entries, hasMore: page.hasMore, state: this.stateFor(handle, origin) };
			}
			case "session.prompt": {
				const handle = this.requireHandle(request.sessionId);
				const payload = asRecord(request.payload);
				const text = typeof payload.text === "string" ? payload.text : "";
				if (!text.trim()) throw new RemoteOperationError("invalid_frame", "prompt text is required");
				const prepared = prepareRemotePrompt(text);
				if (payload.submissionId !== undefined && !handle.path.toLowerCase().endsWith(".jsonl")) {
					const id = readPromptSubmissionId(payload.submissionId);
					if (!id || payload.attachments !== undefined)
						throw new RemoteOperationError("invalid_frame", "Invalid text submission");
					if (!pairingScope || !currentLink || !handle.catalogId)
						throw new RemoteOperationError("unauthorized", "Missing pairing scope");
					const messageId = `mobile:${sha256Hex(JSON.stringify([pairingScope, handle.catalogId, id]))}`;
					return this.prompt(handle, text, { ...prepared, messageId }, undefined, currentLink, origin);
				}
				return this.prompt(handle, text, prepared, payload.attachments, currentLink);
			}
			case "session.upload": {
				const handle = this.requireHandle(request.sessionId);
				return { uploadId: await this.upload(handle, asRecord(request.payload)) };
			}
			case "model.list": {
				const handle = this.requireHandle(request.sessionId);
				const tracked = await this.ensureOpen(handle, false);
				return { models: this.modelOptions(tracked.sessionId) };
			}
			case "skill.list":
				return { skills: await this.options.listSkills(await this.skillScope(request.payload)) };
			case "session.configure": {
				const handle = this.requireHandle(request.sessionId);
				const tracked = await this.ensureOpen(handle, true);
				await this.configure(tracked.sessionId, asRecord(request.payload));
				const state = this.stateFor(handle);
				await this.emitState(handle.key, state);
				return { state };
			}
			case "session.rename": {
				const handle = this.requireHandle(request.sessionId);
				const payload = asRecord(request.payload);
				const title = typeof payload.title === "string" ? payload.title.trim().slice(0, MAX_TITLE_LENGTH) : "";
				if (!title) throw new RemoteOperationError("invalid_frame", "title is required");
				await this.options.sessionCommands.rename(handle.path, title);
				return { session: await this.summaryFor(handle) };
			}
			case "session.pin": {
				const handle = this.requireHandle(request.sessionId);
				this.options.pins.set(handle.path, asRecord(request.payload).pinned === true);
				return { session: await this.summaryFor(handle) };
			}
			case "session.delete": {
				const handle = this.requireHandle(request.sessionId);
				if (this.isRunning(handle)) {
					throw new RemoteOperationError("busy", "Finish or stop the current turn before deleting", true);
				}
				await this.options.sessionCommands.delete(handle.path);
				this.forget(handle);
				this.scheduleListRefresh();
				return { deleted: true };
			}
			case "session.respond": {
				const handle = this.requireHandle(request.sessionId);
				const payload = asRecord(request.payload);
				const requestId = typeof payload.requestId === "string" ? payload.requestId : "";
				if (!requestId) throw new RemoteOperationError("invalid_frame", "question requestId is required");
				if (requestId.startsWith("file-approval:")) return this.fileApprovals.respond(handle.key, origin, payload);
				const pending = this.options.questions.listPendingQuestions().find((item) => item.requestId === requestId);
				if (
					!pending ||
					(handle.sessionId && pending.sessionId !== handle.sessionId) ||
					this.options.runtime.getSessionPath(pending.sessionId) !== handle.path
				)
					throw new RemoteOperationError("not_found", "Question request is no longer pending");
				const result = readQuestionResult(payload);
				if (!handle.path.toLowerCase().endsWith(".jsonl")) {
					// 普通问答可由任一已配对设备回答，但旁观或另一条链路不能延续这次提交。
					if (!pairingScope || !currentLink?.())
						throw new RemoteOperationError("unauthorized", "Missing pairing scope");
					if (
						!matchesDurableQuestionReply(pending.questions, {
							cancelled: payload.cancelled,
							answers: payload.answers,
						})
					)
						throw new RemoteOperationError("invalid_frame", "Answers do not match the pending questions");
					await this.verifyActiveInteraction(handle, { ...handle });
					if (!currentLink()) throw new RemoteOperationError("unauthorized", "Remote link retired");
					if (
						pending.sessionId !== handle.catalogId ||
						!this.options.questions.listPendingQuestions().includes(pending)
					)
						throw new RemoteOperationError("not_found", "Question request is no longer pending");
				}
				if (!this.options.questions.answer(requestId, result)) {
					throw new RemoteOperationError("not_found", "Question request is no longer pending");
				}
				return { responded: true };
			}
			case "session.abort": {
				const handle = this.requireHandle(request.sessionId);
				if (!handle.sessionId || !this.isCurrentHandle(handle, handle.sessionId) || !this.isRunning(handle))
					throw new RemoteOperationError("not_found", "Session is not attached");
				await this.options.runtime.abort(handle.sessionId);
				return { aborted: true };
			}
			case "session.resume":
				return { resumed: true };
			case "diagnostics.snapshot":
				return this.diagnostics();
			case "file.list":
				return await this.options.files.list(this.requireHandle(request.sessionId).cwd, request.payload);
			case "file.stat":
				return await this.options.files.stat(this.requireHandle(request.sessionId).cwd, request.payload);
			case "file.read":
				return await this.options.files.read(this.requireHandle(request.sessionId).cwd, request.payload);
			case "tool.result": {
				const handle = this.requireHandle(request.sessionId);
				const toolCallId = asRecord(request.payload).toolCallId;
				if (typeof toolCallId !== "string" || !toolCallId) {
					throw new RemoteOperationError("invalid_frame", "toolCallId is required");
				}
				return findToolResult(await this.historyFor(handle), toolCallId);
			}
			case "action.run":
				if (!this.options.actions) throw new RemoteOperationError("not_found", "Action is not offered to phones");
				return runRemoteAction(this.options.actions, request.payload);
		}
	}

	diagnostics(): RemoteDiagnosticsSnapshot {
		return {
			...this.options.deviceStatus(),
			liveSessionCount: this.tracked.size,
			...(this.options.hardware?.() ?? {}),
		};
	}

	// ---- catalog ----

	/**
	 * The phone names a project by its cwd. Only the desktop's own projects may
	 * scope the lookup, so a phone cannot make the desktop scan arbitrary paths;
	 * anything else, the conversation root included, gets global skills.
	 */
	private async skillScope(payload: unknown): Promise<string | undefined> {
		const cwd = asRecord(payload).cwd;
		if (typeof cwd !== "string" || !cwd.trim()) return undefined;
		const projects = await this.options.listProjects();
		return projects.some((project) => project.cwd === cwd) ? cwd : undefined;
	}

	private async listProjects(): Promise<RemoteProjectSummary[]> {
		const projects = await this.options.listProjects();
		const sessions = await this.listSessions();
		const count = (cwd: string): number => sessions.filter((session) => session.projectCwd === cwd).length;
		return [
			{
				cwd: this.options.conversationCwd,
				name: this.options.conversationLabel,
				kind: "conversation",
				sessionCount: count(this.options.conversationCwd),
			},
			...projects.map((project) => ({
				cwd: project.cwd,
				name: project.name,
				kind: "project" as const,
				sessionCount: count(project.cwd),
			})),
		];
	}

	private async listSessions(): Promise<RemoteSessionSummary[]> {
		const generation = this.generation;
		const cached = this.summariesCache;
		if (cached && this.now() - cached.at < 1_500) return cached.sessions;
		const projects = await this.options.listProjects();
		const roots: RemoteMirrorProject[] = [
			{ cwd: this.options.conversationCwd, name: this.options.conversationLabel },
			...projects,
		];
		const running = new Set(this.options.runtime.getRunningSessionPaths());
		const waiting = this.pendingQuestionPaths();
		const pins = this.options.pins.list();
		const summaries: RemoteSessionSummary[] = [];
		for (const root of roots) {
			if (generation !== this.generation) return [];
			let entries: DesktopSessionHistoryInfo[];
			try {
				entries = await this.options.conversations.listSessions(root.cwd);
			} catch (error) {
				log.debug("remote mirror could not list a project", { error: describe(error) });
				continue;
			}
			if (generation !== this.generation) return [];
			for (const entry of entries) {
				if (!entry.access.readHistory) continue;
				const handle = this.registerHandle(entry.path, entry.cwd, root);
				handle.catalogId = entry.id;
				summaries.push(this.summarize(handle, entry, running, waiting, pins.get(entry.path)));
			}
		}
		if (generation !== this.generation) return [];
		summaries.sort((a, b) => b.updatedAt - a.updatedAt);
		// Pinned sessions stay listed however old they are; the phone keeps them on top.
		const sessions = summaries.filter((session, index) => index < MAX_LIST || session.pinnedAt !== undefined);
		this.summariesCache = { at: this.now(), sessions };
		return sessions;
	}

	private summarize(
		handle: SessionHandle,
		entry: DesktopSessionHistoryInfo,
		running: Set<string>,
		waiting: Set<string>,
		pinnedAt: number | undefined,
	): RemoteSessionSummary {
		const tracked = handle.sessionId ? this.tracked.get(handle.sessionId) : undefined;
		return {
			id: handle.key,
			projectCwd: handle.projectCwd,
			projectName: handle.projectName,
			title: (entry.name ?? entry.firstMessage ?? "").trim(),
			preview: entry.lastMessagePreview,
			updatedAt: entry.modifiedAt,
			status: waiting.has(handle.path) ? "waiting_input" : running.has(handle.path) ? "running" : "idle",
			live: tracked !== undefined || running.has(handle.path),
			...(pinnedAt === undefined ? {} : { pinnedAt }),
		};
	}

	private async summaryFor(handle: SessionHandle): Promise<RemoteSessionSummary> {
		this.summariesCache = undefined;
		const sessions = await this.listSessions();
		const found = sessions.find((session) => session.id === handle.key);
		if (found) return found;
		const state = this.stateFor(handle);
		return {
			id: handle.key,
			projectCwd: handle.projectCwd,
			projectName: handle.projectName,
			title: "",
			updatedAt: this.now(),
			status: state.status,
			live: handle.sessionId !== undefined,
		};
	}

	private registerHandle(path: string, cwd: string, root: RemoteMirrorProject): SessionHandle {
		const existing = this.handlesByPath.get(path);
		if (existing) {
			existing.cwd = cwd;
			existing.projectCwd = root.cwd;
			existing.projectName = root.name;
			return existing;
		}
		const handle: SessionHandle = {
			key: keyForPath(path),
			path,
			cwd,
			projectCwd: root.cwd,
			projectName: root.name,
		};
		this.handles.set(handle.key, handle);
		this.handlesByPath.set(path, handle);
		return handle;
	}

	private async handleForPath(path: string): Promise<SessionHandle | undefined> {
		const known = this.handlesByPath.get(path);
		if (known) return known;
		this.summariesCache = undefined;
		await this.listSessions();
		return this.handlesByPath.get(path);
	}

	private isRunning(handle: SessionHandle): boolean {
		if (this.options.runtime.getRunningSessionPaths().includes(handle.path)) return true;
		return handle.sessionId !== undefined && this.options.runtime.getState(handle.sessionId).isStreaming;
	}

	/** Drops everything the mirror kept for a session that no longer exists. */
	private forget(handle: SessionHandle): void {
		const tracked = handle.sessionId ? this.tracked.get(handle.sessionId) : undefined;
		if (tracked) this.untrack(tracked, true);
		this.handles.delete(handle.key);
		this.handlesByPath.delete(handle.path);
		for (const [id, upload] of this.uploads) if (upload.sessionKey === handle.key) this.uploads.delete(id);
		this.summariesCache = undefined;
	}

	private requireHandle(key: string | undefined, expected?: SessionHandle): SessionHandle {
		const handle = key ? this.handles.get(key) : undefined;
		if (!handle || (expected && expected !== handle))
			throw new RemoteOperationError("not_found", "Desktop session was not found");
		if (handle.sessionId) {
			const path = this.options.runtime.getSessionPath(handle.sessionId);
			if (path !== undefined && path !== handle.path) {
				this.forget(handle);
				throw new RemoteOperationError("not_found", "Desktop session was not found");
			}
		}
		return handle;
	}

	// ---- live sessions ----

	private async createSession(projectCwd: string | undefined): Promise<RemoteSessionSummary> {
		const generation = this.generation;
		const cwd = projectCwd ?? this.options.conversationCwd;
		const projects = await this.options.listProjects();
		const root =
			cwd === this.options.conversationCwd || this.options.isConversationCwd(cwd)
				? { cwd: this.options.conversationCwd, name: this.options.conversationLabel }
				: projects.find((project) => project.cwd === cwd);
		if (!root || generation !== this.generation)
			throw new RemoteOperationError("not_found", "Project is not open on the desktop");
		const session = await this.options.conversations.createSession(
			{ cwd },
			root.cwd === this.options.conversationCwd ? "conversation" : "other",
			"interactive",
		);
		if (generation !== this.generation) throw new RemoteOperationError("not_found", "Session is no longer tracked");
		const handle = this.registerHandle(session.sessionPath, session.cwd, root);
		this.adopt(handle, session, true);
		this.scheduleListRefresh();
		return await this.summaryFor(handle);
	}

	// 同一路径重连可得到相同的公开键，异步回执仍须属于原句柄与原目录项。
	private checkHandle(handle: SessionHandle, original: SessionHandle): void {
		this.requireHandle(original.key, handle);
		if (
			handle.path !== original.path ||
			handle.catalogId !== original.catalogId ||
			handle.cwd !== original.cwd ||
			handle.projectCwd !== original.projectCwd
		)
			throw new RemoteOperationError("not_found", "Session is no longer tracked");
	}

	private async verifyAccess(
		handle: SessionHandle,
		original: SessionHandle,
		purpose: "history" | "prompt",
	): Promise<void> {
		this.checkHandle(handle, original);
		const { catalogId, path, cwd, projectCwd } = original;
		if (path.toLowerCase().endsWith(".jsonl")) return;
		// 归档项目仍可能在桌面历史根中；不能以历史根代替活动项目，交互查权期间项目也可能归档。
		const active = async () => (await this.options.listProjects()).some((project) => project.cwd === projectCwd);
		const project = projectCwd !== this.options.conversationCwd;
		if (!catalogId || (project && !(await active())))
			throw new RemoteOperationError("not_found", "Desktop session unavailable");
		this.checkHandle(handle, original);
		const access = await this.options.conversations.resolveSessionAccess?.(cwd, path, catalogId);
		if (!access?.readHistory || (purpose === "prompt" && (!access.resume || (project && !(await active())))))
			throw new RemoteOperationError("not_found", "Desktop session unavailable");
	}

	// 两端都先 open 再拉历史。查看只查已授权目录，不执行交互式重开，也不固定旁观订阅。
	private async openManagedHistory(handle: SessionHandle, origin?: ApprovalOrigin) {
		const { conversations, runtime } = this.options;
		const original = { ...handle };
		const { catalogId, path, cwd, projectCwd } = original;
		const entry = (await conversations.listSessions(projectCwd)).find(
			(row) => row.id === catalogId && row.path === path && row.cwd === cwd,
		);
		if (!catalogId || !entry?.access.readHistory)
			throw new RemoteOperationError("not_found", "Desktop session was not found");
		await this.verifyAccess(handle, original, "history");
		this.checkHandle(handle, original);
		const running = new Set(runtime.getRunningSessionPaths());
		if (running.has(path)) {
			if (runtime.getSessionPath(catalogId) !== path)
				throw new RemoteOperationError("not_found", "Session is not attached");
			this.adopt(handle, { sessionId: catalogId }, false);
		}
		return {
			session: this.summarize(
				handle,
				entry,
				running,
				this.pendingQuestionPaths(),
				this.options.pins.list().get(path),
			),
			state: this.stateFor(handle, origin),
		};
	}

	private async ensureOpen(handle: SessionHandle, pinned: boolean): Promise<TrackedSession> {
		const current = handle.sessionId ? this.tracked.get(handle.sessionId) : undefined;
		// 运行中自动跟随不等于手机已通过完整交互配置检查。
		if (current && current.handle === handle && current.pinned) {
			return current;
		}
		const generation = this.generation;
		const session = await this.options.conversations.openSession(handle.path, undefined, "interactive");
		if (generation !== this.generation || this.handles.get(handle.key) !== handle)
			throw new RemoteOperationError("not_found", "Session is no longer tracked");
		return this.adopt(handle, session, pinned);
	}

	private adopt(
		handle: SessionHandle,
		session: Pick<DesktopConversationSession, "sessionId">,
		pinned: boolean,
	): TrackedSession {
		const existing = this.tracked.get(session.sessionId);
		if (existing) {
			if (existing.handle !== handle) throw new RemoteOperationError("not_found", "Session changed during open");
			if (pinned) existing.pinned = true;
			return existing;
		}
		const tracked: TrackedSession = {
			handle,
			sessionId: session.sessionId,
			unsubscribe: () => undefined,
			assistantBuffer: "",
			thinkingBuffer: "",
			observedText: "",
			lastUserTimestamp: lastUserTimestamp(this.options.runtime.getMessages(session.sessionId)),
			pinned,
		};
		tracked.unsubscribe = this.options.runtime.subscribe(session.sessionId, (event) =>
			this.handleRuntimeEvent(tracked, event),
		);
		handle.sessionId = session.sessionId;
		this.tracked.set(session.sessionId, tracked);
		return tracked;
	}

	private untrack(tracked: TrackedSession, forget: boolean): void {
		if (tracked.flushTimer) clearTimeout(tracked.flushTimer);
		tracked.flushTimer = undefined;
		tracked.unsubscribe();
		if (forget) this.tracked.delete(tracked.sessionId);
	}

	// ---- uploads & settings ----

	private async upload(handle: SessionHandle, payload: Record<string, unknown>): Promise<string> {
		const kind = payload.kind === "image" || payload.kind === "file" ? payload.kind : undefined;
		const name = typeof payload.name === "string" ? payload.name : "";
		const mimeType = typeof payload.mimeType === "string" ? payload.mimeType : "application/octet-stream";
		const data = typeof payload.data === "string" ? payload.data : "";
		if (!kind || !data) throw new RemoteOperationError("invalid_frame", "upload kind and data are required");
		const bytes = Buffer.from(data, "base64");
		if (bytes.byteLength === 0 || bytes.byteLength > REMOTE_MAX_UPLOAD_BYTES) {
			throw new RemoteOperationError("invalid_frame", "upload is empty or too large");
		}
		const original = { ...handle };
		const path = await this.options.saveUpload(handle.key, { kind, name, mimeType, bytes });
		this.checkHandle(handle, original);
		this.dropStaleUploads();
		const uploadId = randomUUID();
		this.uploads.set(uploadId, { sessionKey: handle.key, ref: { kind, path }, at: this.now() });
		return uploadId;
	}

	/** Resolves a prompt's upload ids; each id is used once and only for the session it was uploaded to. */
	private takeUploads(handle: SessionHandle, value: unknown): PromptAttachmentRef[] {
		if (value === undefined) return [];
		if (!Array.isArray(value)) throw new RemoteOperationError("invalid_frame", "attachments must be upload ids");
		const refs: PromptAttachmentRef[] = [];
		for (const id of value) {
			const upload = typeof id === "string" ? this.uploads.get(id) : undefined;
			if (!upload || upload.sessionKey !== handle.key) {
				throw new RemoteOperationError("not_found", "Attachment upload is unknown or expired");
			}
			refs.push(upload.ref);
		}
		for (const id of value) this.uploads.delete(id as string);
		return refs;
	}

	private dropStaleUploads(): void {
		const cutoff = this.now() - UPLOAD_TTL_MS;
		for (const [id, upload] of this.uploads) {
			if (upload.at < cutoff || this.uploads.size >= MAX_PENDING_UPLOADS) this.uploads.delete(id);
		}
	}

	private modelOptions(sessionId: string): RemoteModelOption[] {
		return this.options.runtime.readSessionAvailableModels(sessionId).map((model) => {
			const preset = getModelReasoningPreset(model);
			// Same menu as the desktop: "off" (or the model's own "none") comes first.
			const levels = preset
				? preset.levels.includes("none")
					? ["none", ...preset.levels.filter((level) => level !== "none" && level !== "off")]
					: ["off", ...preset.levels.filter((level) => level !== "off")]
				: [];
			return {
				key: `${model.provider}/${model.id}`,
				name: model.name || model.id,
				provider: model.provider,
				thinkingLevels: levels,
				defaultThinkingLevel: preset?.default,
				supportsImage: model.input.includes("image"),
			};
		});
	}

	private async configure(sessionId: string, payload: Record<string, unknown>): Promise<void> {
		const patch: SettingsPatch = {};
		if (typeof payload.modelKey === "string" && payload.modelKey) {
			const known = this.modelOptions(sessionId).some((model) => model.key === payload.modelKey);
			if (!known) throw new RemoteOperationError("not_found", "Model is not available on the desktop");
			patch.modelKey = payload.modelKey;
		}
		if (typeof payload.thinkingLevel === "string" && payload.thinkingLevel) {
			patch.thinkingLevel = payload.thinkingLevel;
		}
		if (!patch.modelKey && !patch.thinkingLevel) {
			throw new RemoteOperationError("invalid_frame", "modelKey or thinkingLevel is required");
		}
		if (this.options.runtime.getState(sessionId).isStreaming) {
			throw new RemoteOperationError("busy", "Finish or stop the current turn before switching", true);
		}
		await this.options.runtime.updateSettings(sessionId, patch);
	}

	private async openManagedPrompt(
		handle: SessionHandle,
		original: SessionHandle,
	): Promise<DesktopConversationSession> {
		// 每轮都经原交互式配置，不能把历史读取权或上轮固定订阅视作本轮执行权。
		await this.verifyAccess(handle, original, "prompt");
		this.checkHandle(handle, original);
		const session = await this.options.conversations.openSession(original.path, undefined, "interactive");
		if (
			session.sessionId !== original.catalogId ||
			session.sessionPath !== original.path ||
			session.cwd !== original.cwd ||
			session.listCwd !== original.projectCwd ||
			session.source !== "interactive"
		)
			throw new RemoteOperationError("not_found", "Desktop session unavailable");
		return session;
	}

	/** `text` is what the phone typed and is echoed as is; the runtime gets `prepared`. */
	private async prompt(
		handle: SessionHandle,
		text: string,
		prepared: PromptRequest,
		uploads: unknown,
		currentLink?: () => boolean,
		origin?: ApprovalOrigin,
	): Promise<RemoteResponsePayloads["session.prompt"]> {
		const original = { ...handle };
		const managed = !original.path.toLowerCase().endsWith(".jsonl");
		const requireLink = () => {
			if (managed && currentLink && !currentLink())
				throw new RemoteOperationError("unauthorized", "Remote link retired");
		};
		requireLink();
		if (this.sending.has(handle))
			throw new RemoteOperationError("busy", "Desktop session is already processing a turn", true);
		const attachments = this.takeUploads(handle, uploads);
		if (managed) this.sending.add(handle);
		try {
			const existing = managed ? undefined : await this.ensureOpen(handle, true);
			const opened = existing ?? (await this.openManagedPrompt(handle, original));
			const { sessionId } = opened;
			const check = (initial = false) => {
				requireLink();
				if (managed) {
					this.checkHandle(handle, original);
					if (
						(handle.sessionId !== undefined && handle.sessionId !== sessionId) ||
						this.options.runtime.getSessionPath(sessionId) !== original.path
					)
						throw new RemoteOperationError("not_found", "Session is no longer tracked");
				} else if (this.tracked.get(sessionId) !== existing || !this.isCurrentHandle(handle, sessionId)) {
					throw new RemoteOperationError("not_found", "Session is no longer tracked");
				}
				if (
					(initial || managed) &&
					(this.options.runtime.getState(sessionId).isStreaming ||
						(managed && this.options.runtime.getRunningSessionPaths().includes(original.path)))
				)
					throw new RemoteOperationError("busy", "Desktop session is already processing a turn", true);
			};
			// 广播可能等待网络。只有发起本轮的目录项仍有交互权才可继续，最后一次复核后同步派发。
			if (managed) await this.verifyAccess(handle, original, "prompt");
			check(true);
			const keyed = managed && !!prepared.messageId;
			if (!keyed) {
				await this.emitMessage(handle.key, { kind: "user", text, at: this.now() });
				if (managed) await this.verifyAccess(handle, original, "prompt");
				check();
				await this.emitState(handle.key, { status: "running" });
				if (managed) await this.verifyAccess(handle, original, "prompt");
				check();
			}
			const tracked = existing ?? this.adopt(handle, opened, true);
			if (!keyed) tracked.pendingUserText = prepared.text;
			return await this.submitPrompt(tracked, attachments.length ? { ...prepared, attachments } : prepared, origin);
		} catch (error) {
			this.sending.delete(handle);
			throw error;
		}
	}

	private async verifyActiveInteraction(handle: SessionHandle, original: SessionHandle) {
		await this.verifyAccess(handle, original, "prompt");
		this.checkHandle(handle, original);
		if (!original.catalogId || !this.isCurrentHandle(handle, original.catalogId) || !this.isRunning(handle))
			throw new RemoteOperationError("not_found", "Session is no longer active");
	}

	// 新消息只经原运行事件回显。重提命中原收据时没有新事件，手机改为刷新历史。
	private async submitPrompt(
		tracked: TrackedSession,
		prompt: PromptRequest,
		origin?: ApprovalOrigin,
	): Promise<RemoteResponsePayloads["session.prompt"]> {
		const { sessionId, handle } = tracked;
		let unsubscribe: (() => void) | undefined;
		let release: (() => void) | undefined;
		const original = { ...handle };
		const admission =
			prompt.messageId &&
			new Promise<void>((resolve) => {
				unsubscribe = this.options.runtime.subscribe(sessionId, (event) => {
					if (
						event.type === "conversation.message.appended" &&
						event.message.role === "user" &&
						event.messageId === prompt.messageId
					) {
						resolve();
						if (origin?.current() && !release && this.isCurrentHandle(handle, sessionId)) {
							release = this.options.runtime.delegateMobileApproval?.(
								sessionId,
								event.turnId,
								origin.pairing,
								this.fileApprovals.offer(handle.key, origin, () =>
									this.verifyActiveInteraction(handle, original),
								),
							);
						}
					}
				});
			});
		try {
			const completed = this.options.conversations
				.promptInteractiveSession(sessionId, prompt, handle.cwd)
				.finally(() => {
					release?.();
					this.sending.delete(handle);
				});
			if (admission) {
				const result = await Promise.race([admission, completed]);
				if (result) {
					if (!result.turnId && result.status !== "queued")
						throw new RemoteOperationError("internal_error", "Unconfirmed submission");
					return { accepted: true, replayed: true };
				}
			}
			void completed.catch(async (error: unknown) => {
				log.warn("remote prompt failed", { error: describe(error) });
				if (this.tracked.get(sessionId) !== tracked || !this.isCurrentHandle(handle, sessionId)) return;
				await this.emitState(handle.key, {
					status: "error",
					error: { code: "turn_failed", message: safeErrorMessage(error) },
				});
			});
			return { accepted: true };
		} finally {
			unsubscribe?.();
		}
	}

	private async followRunning(handle: SessionHandle) {
		const id = handle.catalogId;
		if (id && this.options.runtime.getSessionPath(id) === handle.path) this.adopt(handle, { sessionId: id }, false);
		else if (handle.path.toLowerCase().endsWith(".jsonl")) await this.ensureOpen(handle, false);
	}

	private async handleRunningChanged(sessionPath: string, running: boolean, sessionId?: string): Promise<void> {
		if (!this.started) return;
		this.scheduleListRefresh();
		if (!running) {
			const tracked = sessionId ? this.tracked.get(sessionId) : undefined;
			// Runtime 先同步移出 running 集合，再向订阅者投递 agent_end。
			if (tracked && !tracked.pinned && tracked.handle.path === sessionPath) {
				queueMicrotask(() => {
					if (
						this.tracked.get(tracked.sessionId) === tracked &&
						!tracked.pinned &&
						!this.options.runtime.getRunningSessionPaths().includes(sessionPath)
					)
						this.untrack(tracked, true);
				});
			}
			return;
		}
		try {
			const generation = this.generation;
			const handle = await this.handleForPath(sessionPath);
			if (
				!handle ||
				generation !== this.generation ||
				!this.options.runtime.getRunningSessionPaths().includes(sessionPath)
			)
				return;
			if (sessionId && !this.tracked.has(sessionId)) {
				if (this.options.runtime.getSessionPath(sessionId) !== sessionPath) return;
				const tracked = this.adopt(handle, { sessionId }, false);
				// "Running" is reported once the turn has begun, so the user's message
				// is already in history and `agent_start` may have fired before we
				// subscribed. Announce the turn now instead of waiting for it.
				tracked.lastUserTimestamp = previousUserTimestamp(this.options.runtime.getMessages(sessionId));
				this.emitDesktopUserMessage(tracked);
				void this.emitState(handle.key, { status: "running", ...this.modelFor(sessionId) });
			} else if (!sessionId) {
				await this.followRunning(handle);
			}
		} catch (error) {
			log.debug("remote mirror could not follow a running session", { error: describe(error) });
		}
	}

	private handleRuntimeEvent(tracked: TrackedSession, event: SessionEvent): void {
		const key = tracked.handle.key;
		if (event.channel === "assistant") {
			if (event.type === "text_delta") {
				this.bufferDelta(tracked, "assistant", event.delta);
				return;
			}
			if (event.type === "thinking_delta") {
				this.bufferDelta(tracked, "thinking", event.delta);
				return;
			}
			if (event.type === "toolcall_start" || event.type === "toolcall_delta" || event.type === "toolcall_end") {
				const call = event.partial.content[event.contentIndex];
				if (call?.type !== "toolCall") return;
				this.flush(tracked);
				void this.emitTool(key, {
					toolCallId: call.id,
					toolName: call.name,
					phase: "generating",
					...(event.type === "toolcall_start" ? {} : { args: preview(call.arguments) }),
				});
				return;
			}
			if (event.type === "done" || event.type === "error") {
				const message = event.type === "done" ? event.message : event.error;
				const text = textOf(message.content);
				const missing =
					tracked.observedText && text.startsWith(tracked.observedText)
						? text.slice(tracked.observedText.length)
						: text;
				if (missing) this.bufferDelta(tracked, "assistant", missing);
				this.flush(tracked);
			}
			return;
		}
		switch (event.type) {
			case "tool.start":
				this.flush(tracked);
				void this.emitTool(key, {
					toolCallId: event.toolCallId,
					toolName: event.toolName,
					phase: "started",
					args: preview(event.args),
				});
				return;
			case "tool.update":
				void this.emitTool(key, {
					toolCallId: event.toolCallId,
					toolName: event.toolName,
					phase: "updated",
					result: preview(event.partialResult),
				});
				return;
			case "tool.phase":
				void this.emitTool(key, {
					toolCallId: event.toolCallId,
					toolName: event.toolName,
					phase: "phase",
					label: event.label,
				});
				return;
			case "tool.end":
				this.flush(tracked);
				void this.emitTool(key, {
					toolCallId: event.toolCallId,
					toolName: event.toolName,
					phase: event.isError ? "failed" : "completed",
					result: preview(event.result),
					durationMs: event.durationMs,
				});
				return;
			case "retry.start":
				void this.emitState(key, { status: "running", detail: `retry ${event.attempt}/${event.maxAttempts}` });
				return;
			case "retry.end":
			case "compaction.end":
				void this.emitState(key, { status: "running" });
				return;
			case "compaction.start":
				this.flush(tracked);
				void this.emitState(key, { status: "running", detail: "compacting" });
				return;
			case "usage.update":
				if (typeof event.contextPercent === "number") {
					void this.emitState(key, { status: "running", contextPercent: event.contextPercent });
				}
				return;
			case "conversation.turn.failed":
			case "error": {
				if (event.turnId && tracked.turnId && event.turnId !== tracked.turnId) return;
				this.flush(tracked);
				const error = { code: String(event.error.code ?? "turn_failed"), message: safeErrorMessage(event.error) };
				// Kernel 重试可暂扣终态；非轮次错误仍立即报告。
				if (event.turnId) tracked.failure = error;
				else void this.emitState(key, { status: "error", error });
				return;
			}
			case "session.lifecycle":
				if (event.phase === "agent_start") {
					tracked.turnId = event.turnId;
					tracked.failure = undefined;
					tracked.ended = false;
				} else if (event.turnId && tracked.turnId && event.turnId !== tracked.turnId) return;
				this.handleLifecycle(tracked, event.phase);
				return;
			case "session.path_changed":
				if (event.path && event.path !== tracked.handle.path) {
					this.handlesByPath.delete(tracked.handle.path);
					tracked.handle.path = event.path;
					this.handlesByPath.set(event.path, tracked.handle);
				}
				return;
			default:
				return;
		}
	}

	private handleLifecycle(tracked: TrackedSession, phase: string): void {
		const key = tracked.handle.key;
		switch (phase) {
			case "agent_start": {
				tracked.observedText = "";
				this.emitDesktopUserMessage(tracked);
				void this.emitState(key, { status: "running", ...this.modelFor(tracked.sessionId) });
				return;
			}
			case "turn_start":
				tracked.observedText = "";
				return;
			case "turn_end":
				this.flush(tracked);
				return;
			case "aborted":
			case "agent_end": {
				if (tracked.ended) return;
				tracked.ended = true;
				this.flush(tracked);
				void this.emitMessage(key, { kind: "turn_end", at: this.now() });
				if (phase === "aborted") void this.emitState(key, { status: "aborted" });
				else if (tracked.failure) void this.emitState(key, { status: "error", error: tracked.failure });
				else void this.emitState(key, { status: "completed" });
				this.scheduleListRefresh();
				return;
			}
			default:
				return;
		}
	}

	/** A turn started on the desktop carries a user message the phone never saw; replay it from history. */
	private emitDesktopUserMessage(tracked: TrackedSession): void {
		const messages = this.options.runtime.getMessages(tracked.sessionId);
		for (let index = messages.length - 1; index >= 0; index -= 1) {
			const message = messages[index];
			if (message?.role !== "user") continue;
			if (message.timestamp <= tracked.lastUserTimestamp) return;
			tracked.lastUserTimestamp = message.timestamp;
			const text = textOf(message.content);
			if (tracked.pendingUserText !== undefined && tracked.pendingUserText === text) {
				tracked.pendingUserText = undefined;
				return;
			}
			tracked.pendingUserText = undefined;
			void this.emitMessage(tracked.handle.key, { kind: "user", text, at: message.timestamp });
			return;
		}
	}

	private bufferDelta(tracked: TrackedSession, channel: "assistant" | "thinking", delta: string): void {
		if (!delta) return;
		if (channel === "assistant") {
			tracked.assistantBuffer += delta;
			tracked.observedText += delta;
		} else tracked.thinkingBuffer += delta;
		if (tracked.flushTimer) return;
		tracked.flushTimer = setTimeout(() => {
			tracked.flushTimer = undefined;
			this.flush(tracked);
		}, this.coalesceMs);
	}

	private flush(tracked: TrackedSession): void {
		if (tracked.flushTimer) {
			clearTimeout(tracked.flushTimer);
			tracked.flushTimer = undefined;
		}
		const key = tracked.handle.key;
		if (tracked.thinkingBuffer) {
			const text = tracked.thinkingBuffer;
			tracked.thinkingBuffer = "";
			void this.emitMessage(key, { kind: "thinking_delta", text });
		}
		if (tracked.assistantBuffer) {
			const text = tracked.assistantBuffer;
			tracked.assistantBuffer = "";
			void this.emitMessage(key, { kind: "assistant_delta", text });
		}
	}

	private scheduleListRefresh(): void {
		if (!this.started || this.listTimer) return;
		const generation = this.generation;
		this.listTimer = setTimeout(() => {
			this.listTimer = undefined;
			this.summariesCache = undefined;
			void this.listSessions()
				.then((sessions) =>
					generation === this.generation ? this.options.emit("session.list", { sessions }) : undefined,
				)
				.catch((error: unknown) => log.debug("remote list refresh failed", { error: describe(error) }));
		}, this.listRefreshMs);
		this.listTimer.unref?.();
	}

	// ---- questions ----

	private isCurrentHandle(handle: SessionHandle, sessionId: string): boolean {
		return (
			this.handles.get(handle.key) === handle &&
			handle.sessionId === sessionId &&
			this.options.runtime.getSessionPath(sessionId) === handle.path
		);
	}

	// 推送与补发不像 session.open/history 那样先经过目录授权，不能只相信缓存的句柄。
	private async canPublishQuestion(handle: SessionHandle, requestId: string) {
		const original = { ...handle };
		try {
			await this.verifyAccess(handle, original, "history");
			this.checkHandle(handle, original);
			return (
				!!original.catalogId &&
				this.isCurrentHandle(handle, original.catalogId) &&
				this.options.questions
					.listPendingQuestions()
					.some((item) => item.sessionId === original.catalogId && item.requestId === requestId)
			);
		} catch (error) {
			log.debug("remote question unavailable", { error: describe(error) });
			return false;
		}
	}

	private async handleQuestionAsked(request: CodingAgentQuestionFunctionRequest): Promise<void> {
		const handle = await this.handleForSessionId(request.sessionId);
		const pending = () =>
			this.options.questions
				.listPendingQuestions()
				.some((item) => item.requestId === request.requestId && item.sessionId === request.sessionId);
		if (!handle || !this.isCurrentHandle(handle, request.sessionId) || !pending()) return;
		if (!handle.path.toLowerCase().endsWith(".jsonl") && !(await this.canPublishQuestion(handle, request.requestId)))
			return;
		const question = toRemoteQuestion(request);
		await this.options.emit("session.input", { kind: "question", request: question }, handle.key);
		if (this.isCurrentHandle(handle, request.sessionId) && pending())
			await this.emitState(handle.key, { status: "waiting_input", pendingQuestion: question });
	}

	private async handleQuestionResolved(requestId: string, sessionId: string): Promise<void> {
		const handle = await this.handleForSessionId(sessionId);
		if (!handle || !this.isCurrentHandle(handle, sessionId)) return;
		await this.options.emit("session.input", { kind: "resolved", requestId }, handle.key);
		if (!this.isCurrentHandle(handle, sessionId)) return;
		const streaming = this.options.runtime.getState(sessionId).isStreaming;
		await this.emitState(handle.key, { status: streaming ? "running" : "idle" });
	}

	private async handleForSessionId(sessionId: string): Promise<SessionHandle | undefined> {
		const tracked = this.tracked.get(sessionId);
		if (tracked) return tracked.handle;
		const path = this.options.runtime.getSessionPath(sessionId);
		if (!path) return undefined;
		const generation = this.generation;
		const handle = await this.handleForPath(path);
		if (generation !== this.generation || this.options.runtime.getSessionPath(sessionId) !== path) return;
		if (handle) handle.sessionId = sessionId;
		return handle;
	}

	private pendingQuestionPaths(): Set<string> {
		const paths = new Set<string>();
		for (const request of this.options.questions.listPendingQuestions()) {
			const path = this.options.runtime.getSessionPath(request.sessionId);
			if (path) paths.add(path);
		}
		return paths;
	}

	// ---- state & history ----

	private stateFor(handle: SessionHandle, origin?: ApprovalOrigin): RemoteSessionState {
		const question = this.fileApprovals.visible(handle.key, origin);
		if (question) return { status: "waiting_input", pendingQuestion: question, ...this.modelFor(handle.sessionId) };
		const pending = this.options.questions
			.listPendingQuestions()
			.find((request) => request.sessionId === handle.sessionId);
		if (pending)
			return {
				status: "waiting_input",
				pendingQuestion: toRemoteQuestion(pending),
				...this.modelFor(handle.sessionId),
			};
		if (!handle.sessionId) {
			return { status: this.options.runtime.getRunningSessionPaths().includes(handle.path) ? "running" : "idle" };
		}
		let snapshot: SessionStateSnapshot | undefined;
		try {
			snapshot = this.options.runtime.getState(handle.sessionId);
		} catch {
			snapshot = undefined;
		}
		return {
			status: snapshot?.isStreaming ? "running" : "idle",
			...modelState(snapshot),
			contextPercent: snapshot?.contextPercent ?? undefined,
		};
	}

	private modelFor(sessionId: string | undefined): Pick<RemoteSessionState, "model" | "modelKey" | "thinkingLevel"> {
		if (!sessionId) return {};
		try {
			return modelState(this.options.runtime.getState(sessionId));
		} catch {
			return {};
		}
	}

	private async historyFor(
		handle: SessionHandle,
		request?: Record<string, unknown>,
	): Promise<readonly HistoryEntry[]> {
		const original = { ...handle };
		const { runtime } = this.options;
		const limit = transcriptPageLimit(request?.limit);
		const before = typeof request?.before === "string" ? request.before : undefined;
		const managed = !handle.path.toLowerCase().endsWith(".jsonl");
		let history: readonly HistoryEntry[] | undefined;
		if (
			limit !== undefined &&
			runtime.readDesktopHistoryTail &&
			(managed
				? before === undefined || runtime.readDesktopHistory
				: before === undefined && !handle.sessionId && !runtime.getRunningSessionPaths().includes(handle.path))
		) {
			// A rejected read must propagate. Only a successful but insufficient suffix allows a full read.
			const size = before === undefined ? limit + 1 : MANAGED_HISTORY_TAIL;
			const tail = await runtime.readDesktopHistoryTail(handle.path, size);
			this.checkHandle(handle, original);
			if (tail && canPageTranscriptTail(tail, limit, before)) history = tail;
		}
		history ??= await this.readHistory(handle);
		await this.verifyAccess(handle, original, "history");
		this.checkHandle(handle, original);
		return history;
	}

	private async readHistory(handle: SessionHandle): Promise<HistoryEntry[]> {
		const { runtime } = this.options;
		if (!handle.path.toLowerCase().endsWith(".jsonl")) {
			if (!runtime.readDesktopHistory) throw new RemoteOperationError("not_found", "Desktop session was not found");
			return runtime.readDesktopHistory(handle.path);
		}
		if (handle.sessionId) {
			try {
				return runtime.getFullHistory(handle.sessionId);
			} catch (error) {
				log.debug("remote history read failed", { error: describe(error) });
			}
		}
		// 异步目录可能读取离线副本；失败不可再将同一路径交给同步 JSONL 读取器。
		return runtime.readDesktopHistory
			? runtime.readDesktopHistory(handle.path)
			: runtime.readSessionHistoryFromFile(handle.path).history;
	}

	private async emitMessage(key: string, payload: RemoteMessageEvent): Promise<void> {
		await this.options.emit("session.message", payload, key);
	}

	private async emitTool(key: string, payload: RemoteToolEvent): Promise<void> {
		await this.options.emit("session.tool", payload, key);
	}

	private async emitState(key: string, payload: RemoteSessionState): Promise<void> {
		const state = this.withPendingQuestion(key, payload);
		if (state.pendingQuestion) {
			const handle = this.handles.get(key);
			if (
				!handle ||
				(!handle.path.toLowerCase().endsWith(".jsonl") &&
					!(await this.canPublishQuestion(handle, state.pendingQuestion.requestId)))
			)
				return;
		}
		await this.options.emit("session.state", state, key);
	}

	/**
	 * The turn keeps producing events (usage, retries) while it waits on an
	 * AskUserQuestion; a plain "running" would tell the phone the question is
	 * gone. As long as it is pending, the session is waiting on the user.
	 */
	private withPendingQuestion(key: string, payload: RemoteSessionState): RemoteSessionState {
		if (payload.status !== "running" && payload.status !== "thinking") return payload;
		const pending = this.options.questions.listPendingQuestions().find((request) => {
			const path = this.options.runtime.getSessionPath(request.sessionId);
			return path !== undefined && keyForPath(path) === key;
		});
		return pending ? { ...payload, status: "waiting_input", pendingQuestion: toRemoteQuestion(pending) } : payload;
	}
}

function modelState(
	snapshot: SessionStateSnapshot | undefined,
): Pick<RemoteSessionState, "model" | "modelKey" | "thinkingLevel"> {
	if (!snapshot) return {};
	const model = snapshot.model;
	return {
		model: modelLabel(model),
		modelKey: model?.provider && model.id ? `${model.provider}/${model.id}` : undefined,
		thinkingLevel: snapshot.thinkingLevel,
	};
}

/** Skills stay as `@skill:` text. */
function prepareRemotePrompt(text: string): PromptRequest {
	return { text: prepareInputPrompt(text).text };
}

function asRecord(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}
