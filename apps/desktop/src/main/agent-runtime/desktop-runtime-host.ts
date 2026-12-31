import {
	type PromptRequest,
	RuntimeHost,
	type RuntimeHostOptions,
	type RuntimeQueuePromptIfRunningOutcome,
	type RuntimeTurnPromptOutcome,
	type SessionConfig,
	type SessionExecutionMode,
} from "@pi-square/runtime-core";
import { SessionAdmissionError, type SessionAdmissionResult } from "../../shared/session-admission.js";
import { mainT } from "../i18n/index.js";
import { resolveLinuxBubblewrapBinary } from "../sandbox/binary-resolver.js";
import { getAvailableMacosSandboxExecPath } from "../sandbox/capability.js";
import { resolveWindowsSandboxHostBinary } from "../sandbox/windows-binary-resolver.js";
import type { MobileApprovalOffer } from "./durable-approvals.js";
import { type BindManagedSession, bindDesktopDurableProject, type DesktopDurableProject } from "./durable-project.js";
import { InteractiveProjects } from "./interactive-projects.js";

/** 在 prompt 进入 RuntimeHost 前补充产品侧上下文；实现不得抛错，失败时原样返回。 */
export type DesktopPromptRequestDecorator = (sessionId: string, request: PromptRequest) => Promise<PromptRequest>;

/**
 * 桌面进程的 RuntimeHost。
 *
 * 窗口、手机远程、自动化、Team 成员的轮次都经同一个实例的这几个入口进入，所以产品侧
 * 每轮上下文（如同空间兄弟项目，ADR-0159）在这里统一补，而不是散落到每个调用方。
 */
export interface DesktopRuntimeHostOptions extends RuntimeHostOptions {
	readonly durable?: DesktopDurableProject;
	readonly attachInteractiveProject?: (project: DesktopDurableProject) => void;
	readonly bindManagedSession?: BindManagedSession;
	readonly decoratePromptRequest: DesktopPromptRequestDecorator;
}

export function createDesktopRuntimeHost(
	options: Omit<DesktopRuntimeHostOptions, "sandboxHostPath" | "linuxBubblewrapPath" | "macosSandboxExecPath">,
): DesktopRuntimeHost {
	return new DesktopRuntimeHost({
		...options,
		sandboxHostPath: resolveWindowsSandboxHostBinary()?.path,
		linuxBubblewrapPath: resolveLinuxBubblewrapBinary()?.path,
		macosSandboxExecPath: getAvailableMacosSandboxExecPath(),
	});
}

export class DesktopRuntimeHost extends RuntimeHost {
	private readonly decoratePromptRequest: DesktopPromptRequestDecorator;

	private readonly project?: ReturnType<typeof bindDesktopDurableProject>;
	private readonly interactive?: InteractiveProjects;
	readonly knowledgeRecords?: DesktopDurableProject["knowledgeRecords"];
	readonly batchRecords?: DesktopDurableProject["batchRecords"];
	constructor({
		decoratePromptRequest,
		durable,
		attachInteractiveProject,
		bindManagedSession,
		...options
	}: DesktopRuntimeHostOptions) {
		if (durable && attachInteractiveProject) throw new Error("Conflicting Desktop authorization");
		const project = durable && bindDesktopDurableProject(durable, options, bindManagedSession);
		const interactive =
			attachInteractiveProject && new InteractiveProjects(options, attachInteractiveProject, bindManagedSession);
		super(project?.options ?? interactive?.options() ?? options);
		this.interactive = interactive;
		this.project = project;
		this.knowledgeRecords = durable?.knowledgeRecords;
		this.batchRecords = durable?.batchRecords;
		this.decoratePromptRequest = decoratePromptRequest;
	}

	async prepareInteractiveProject(
		cwd: string,
		choose: () => Promise<DesktopDurableProject | undefined>,
		disposeResident: (id: string) => Promise<void> = (id) => this.disposeSession(id),
		modelKey?: string,
	): Promise<SessionAdmissionResult> {
		// 专项宿主不能通过这条入口扩大原来的授权。
		if (!this.interactive)
			return this.project
				? { status: "ready", executionMode: "sandbox" }
				: { status: "blocked", reason: "invalid-project" };
		return this.interactive.prepare(
			cwd,
			choose,
			async (id) => {
				const path = this.getSessionPath(id);
				if (path && this.getRunningSessionPaths().includes(path)) throw new SessionAdmissionError("busy");
				await disposeResident(id);
			},
			modelKey,
		);
	}

	private forId(id: string) {
		return this.project ?? this.interactive?.byId(id);
	}

	private forPath(path: string) {
		return this.project ?? this.interactive?.byPath(path);
	}

	override async disposeSession(id: string) {
		await super.disposeSession(id);
		this.interactive?.forget(id);
	}

	override async createSession(config: SessionConfig = {}, disposeResident?: (id: string) => Promise<void>) {
		if (config.sessionPath && this.batchRecords?.owns(config.sessionPath))
			throw new Error(mainT("runtime.batchReadOnly"));
		if (config.sessionPath && this.knowledgeRecords?.owns(config.sessionPath))
			throw new Error(mainT("runtime.knowledgeReadOnly"));
		// RuntimeHost 可能按路径合并 pending/active 请求；后端校验无法拦截这两种复用。
		const entry = this.interactive?.byCwd(config.cwd);
		const project = this.project ?? entry?.binding;
		if (!project) return super.createSession(config);
		const result = await project.create(
			config,
			(prepared) => super.createSession(prepared),
			(id) => this.disposeSession(id),
			disposeResident,
		);
		entry?.residents.add(result.sessionId);
		return result;
	}

	override async setExecutionMode(sessionId: string, mode: SessionExecutionMode) {
		if (mode !== "sandbox" && (this.interactive || this.project?.scopeFor(sessionId)))
			throw new Error("Unsupported Durable execution mode");
		return super.setExecutionMode(sessionId, mode);
	}

	override async setGlobalExecutionMode(mode: SessionExecutionMode) {
		if (mode !== "sandbox" && (this.project?.active().length || this.interactive?.hasActive()))
			throw new Error("Unsupported Durable execution mode");
		return super.setGlobalExecutionMode(mode);
	}

	/** 仅供运行状态定位；不能用断连、撤权或旁支的归属信息授予访问权。 */
	activeManagedCwd(path: string) {
		const id = this.forPath(path)?.activeId(path);
		return id && this.getSessionPath(id) === path ? this.readSessionWorkingDirectory(id) : undefined;
	}

	/** 不向界面暴露；业务租约失效不等于物理写者已经交锁。 */
	protectedSessionRoots() {
		return this.project?.protectedRoots() ?? this.interactive?.protectedRoots() ?? [];
	}

	async resolveManagedSession(path: string) {
		return this.forPath(path)?.lookup(path);
	}

	/** 无文本继续会生成新 Turn，但不会新增用户消息。只在同一用户输入内认领已提交结果。 */
	readManagedBatchOutputs(sessionId: string, turnId?: string): ReadonlySet<string> {
		const outputs = this.project?.batchOutputs(sessionId);
		if (!outputs?.size) return new Set();
		const history = this.getFullHistory(sessionId);
		const last = history.at(-1);
		if (
			!turnId ||
			last?.type !== "message" ||
			last.turnId !== turnId ||
			last.message.role !== "assistant" ||
			last.message.stopReason !== "stop"
		)
			return new Set();
		const created = new Set<string>();
		for (let index = history.length - 2; index >= 0; index--) {
			const entry = history[index];
			if (entry.type !== "message") break;
			if (entry.message.role === "user") return created;
			if (entry.message.role === "toolResult" && entry.message.isError === false) {
				const file = outputs.get(entry.message.toolName);
				if (file) created.add(file);
			}
		}
		return new Set();
	}

	resolveBatchDirectory(id: string, workspace: string, parent: string) {
		if (!this.project) throw new Error("Invalid batch session binding");
		return this.project.batchDirectory(id, workspace, parent);
	}

	assertManagedBatchSelection(sessionId: string, sourcePath: string, modelKey?: string, skillName?: string) {
		if (!this.project) throw new Error("Invalid batch session binding");
		this.project.assertBatchSelection(sessionId, sourcePath, modelKey, skillName);
	}

	delegateMobileApproval(sessionId: string, turnId: string, pairing: string, offer: MobileApprovalOffer) {
		const current = () => this.getActiveTurnId(sessionId) === turnId;
		if (!current()) return;
		return this.forId(sessionId)?.delegateApproval(sessionId, pairing, (request, signal, decide) => {
			if (current()) offer(request, signal, (allowed) => current() && decide(allowed));
		});
	}

	captureManagedAnnotation(sessionId: string) {
		const path = this.getSessionPath(sessionId);
		const selected = () => {
			const model = this.getState(sessionId).model;
			return model && `${model.provider}/${model.id}`;
		};
		const key = path && selected();
		if (!path || !key) return;
		return this.forId(sessionId)?.captureAnnotation(sessionId, path, key, () => {
			if (this.getSessionPath(sessionId) !== path || selected() !== key)
				throw new Error("Retired annotation source");
		});
	}

	captureGoalStart(sessionId: string) {
		return this.forId(sessionId)?.captureGoalStart(sessionId);
	}

	isTextOnlyProject(cwd: string) {
		return (this.project ?? this.interactive?.byCwd(cwd).binding)?.textOnly === true;
	}

	selectManagedDesktopSession(cwd: string, path?: string) {
		return (this.project ?? this.interactive?.byCwd(cwd).binding)?.desktopSession(cwd, path);
	}

	managedInteractionPolicy(sessionId: string) {
		return this.forId(sessionId)?.interactionPolicy(sessionId);
	}

	allowsManagedTextInteraction(sessionId: string) {
		return this.managedInteractionPolicy(sessionId) !== undefined;
	}

	/** 仅供主进程 Scheduler；不经 IPC 暴露给消息发送者。 */
	managedAutomationFor(cwd: string) {
		return this.project?.automationFor(cwd);
	}

	managedHistorySignal(sessionId: string) {
		return this.forId(sessionId)?.historySignal?.(sessionId);
	}

	async listManagedSearchSessions(cwd: string) {
		return this.project?.listForSearch(cwd) ?? this.interactive?.listForSearch(cwd) ?? [];
	}

	async readManagedHistory(path: string) {
		return this.forPath(path)?.readHistory(path);
	}

	async readDesktopHistoryPage(path: string, request: { limit: number; before?: string }) {
		const project = this.forPath(path);
		if (!project) throw new Error("Unverified desktop session history");
		return project.readHistoryPage(path, request);
	}

	async readDesktopHistoryTail(path: string, limit: number) {
		return this.forPath(path)?.readHistory(path, limit);
	}

	async readManagedPreview(path: string) {
		const limit = 40;
		const tail = await this.readDesktopHistoryTail(path, limit);
		if (!tail) throw new Error("Unverified session preview");
		// 目标启动输入不进入可见历史。完整短页可从助手开始；满页可能截断首轮，仍等用户起点。
		const first = tail.find((entry) => entry.type === "message");
		if (tail.length < limit && first?.message.role === "assistant") return [...tail];
		const start = tail.findIndex((entry) => entry.type === "message" && entry.message.role === "user");
		return start < 0 ? [] : tail.slice(start);
	}

	async readDesktopHistory(path: string) {
		const managed = await this.readManagedHistory(path);
		if (managed) return [...managed];
		throw new Error("Unverified desktop session history");
	}

	override async prompt(
		sessionId: string,
		request: PromptRequest,
		inlineSkillNames?: readonly string[],
	): Promise<RuntimeTurnPromptOutcome> {
		return super.prompt(sessionId, await this.decorate(sessionId, request, inlineSkillNames));
	}

	override async promptWhenAvailable(
		sessionId: string,
		request: PromptRequest,
		signal?: AbortSignal,
	): Promise<RuntimeTurnPromptOutcome> {
		return super.promptWhenAvailable(sessionId, await this.decorate(sessionId, request), signal);
	}

	override async queuePromptIfRunning(
		sessionId: string,
		request: PromptRequest,
	): Promise<RuntimeQueuePromptIfRunningOutcome> {
		return super.queuePromptIfRunning(sessionId, await this.decorate(sessionId, request));
	}

	private async decorate(
		sessionId: string,
		request: PromptRequest,
		inlineSkillNames?: readonly string[],
	): Promise<PromptRequest> {
		const fixed = this.forId(sessionId)?.desktopModel(sessionId);
		if (this.interactive && !fixed) throw new Error(mainT("runtime.managedModelRejected"));
		if (fixed) {
			const { modelKey, reasoning, ...original } = request;
			const selected = modelKey ?? fixed.modelKey;
			const policy = fixed.reasoningFor?.(selected);
			if (
				!this.allowsManagedTextInteraction(sessionId) ||
				(modelKey !== undefined && modelKey !== fixed.modelKey && !fixed.modelKeys?.includes(modelKey)) ||
				(reasoning !== undefined && (policy ? !policy.levels.includes(reasoning) : reasoning !== "off"))
			)
				throw new Error(mainT("runtime.managedModelRejected"));
			// 单模型保持旧输入摘要；多模型则把当前选择与消息一起提交，不能在出队时重新选择。
			const input = policy
				? { ...original, modelKey: selected, reasoning: reasoning ?? policy.default }
				: fixed.modelKeys
					? { ...original, modelKey: selected }
					: original;
			// 该授权不包含兄弟项目。不得在用户确认的文本之外追加其他工作区信息。
			fixed.verify();
			// 窗口以外的调用者不能凭 promptRef 领取本机材料。
			if (input.promptRef !== undefined) throw new Error(mainT("runtime.managedSkillRejected"));
			if (inlineSkillNames) {
				const { streamingBehavior, ...prompt } = input;
				if (
					!fixed.skillReferences ||
					inlineSkillNames.length !== 1 ||
					streamingBehavior === "steer" ||
					!prompt.messageId
				)
					throw new Error(mainT("runtime.managedSkillRejected"));
				// 窗口默认带 followUp；材料只能直接准入，忙时由原 Inbox 拒绝，不先排队再展开。
				return { ...prompt, promptRef: { kind: "skill", name: inlineSkillNames[0] } };
			}
			if (input.metadata?.unattended === true) {
				const cwd = this.readSessionWorkingDirectory(sessionId);
				if (!cwd || !this.project?.automationFor(cwd)) throw new Error(mainT("runtime.automationDenied"));
				return { ...input, modelKey };
			}
			return input;
		}
		try {
			return await this.decoratePromptRequest(sessionId, request);
		} catch {
			return request;
		}
	}
}
