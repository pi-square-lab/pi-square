import { randomUUID } from "node:crypto";
import { mkdir, readdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import {
	type RuntimeHostOptions,
	type RuntimeHostSessionAssembly,
	type RuntimeHostSessionBackend,
	type RuntimeSessionCatalog,
	runtimeError,
	type SessionConfig,
	type SessionHistoryInfo,
} from "@pi-square/runtime-core";
import type {
	createDurableProcesses,
	createDurableSessionDirectory,
	DurableCatalogRow,
	DurableDirectoryOptions,
	DurableHandlers,
	DurableProcessScope,
} from "@pi-square/runtime-node/durable";
import { DurableProtocolError, durableOwnershipRow } from "@pi-square/runtime-node/durable";
import { isSshProjectUri, normalizeProjectCwd } from "@pi-square/ssh-transport";
import { mainT } from "../i18n/index.js";
import type { KnowledgeRecords } from "../knowledge/managed-records.js";
import { getAppLogger } from "../logger.js";
import type { AnnotationGrant, AnnotationSourceLease } from "../message-annotations/managed.js";
import type { CoexistBatch } from "./coexist-batch.js";
import { type DesktopApprovalBinding, desktopDurableApprovals, type MobileApprovalOffer } from "./durable-approvals.js";
import type { bindAutomation } from "./durable-automation.js";
import type { ProjectToolSources } from "./managed-tool-bridge.js";

/** 仅受信宿主可注入，Main 不引入 Pi、SQLite 或生产凭证。 */
export interface DesktopDurableProject
	extends Pick<
		DurableDirectoryOptions,
		| "cwd"
		| "directory"
		| "listDurable"
		| "readDurable"
		| "readDurableWindow"
		| "isDurableFamilyReserved"
		| "onUnavailable"
		| "canAccessDurable"
	> {
	createDirectory: typeof createDurableSessionDirectory;
	prepareDirectory(create: boolean): Promise<void>;
	readonly creationPaused?: AbortSignal;
	/** 只由 Main 在确认没有本机执行工具后标记，不属于窗口可传的会话配置。 */
	readonly textOnly?: true;
	readonly knowledgeRecords?: KnowledgeRecords;
	attachToolSources?(sources: ProjectToolSources): void;
	readonly batchRecords?: Pick<CoexistBatch, "root" | "list" | "owns" | "lookup" | "readPage" | "signal">;
	automation?: ReturnType<typeof bindAutomation>;
	allowsTextInteraction?(family: string): boolean;
	readonly desktopText?: {
		readonly families: readonly string[];
		issueFamily?(mode: "work" | "coding"): string;
		storageFamily?(id: string): string;
		modeFor?(id: string): "work" | "coding";
		canFork?(id: string): boolean;
		reportPending?(id: string, path: string): Promise<void>;
		readonly modelKey: string;
		readonly modelKeys?: readonly string[];
		reasoningFor?(key: string): { readonly levels: readonly string[]; readonly default: string } | undefined;
		readonly skillReferences?: boolean;
		annotation?(source: AnnotationSourceLease): AnnotationGrant;
		verify(): void;
	};
	mobileApproval?(family: string, pairing: string): { tool: string; signal: AbortSignal } | undefined;
	/** 仅用于单任务专属进程组，严格匹配批次的选项与私有临时目录。 */
	batch?: {
		family: string;
		outputs: ReadonlyMap<string, string>;
		matches(config: SessionConfig): boolean;
		acceptsSelection(sourcePath: string, modelKey?: string, skillName?: string): boolean;
	};
	resolveScope(sessionId: string): DurableProcessScope | undefined;
	/** 只通知已签发的读取租约失效，不以持有信号代替查权。 */
	historySignal?(sessionId: string): AbortSignal;
	/** 配置必须由产品绑定确认，不能将未知 Profile、工具或策略直接丢弃后执行。 */
	acceptsAgent?(selection: NonNullable<SessionConfig["agent"]>, scope: DurableProcessScope): boolean;
	/** 只创建新监督器；启动、失败回滚和关闭均由本组合根拥有。 */
	connect(
		handlers: DurableHandlers,
	): Pick<
		ReturnType<typeof createDurableProcesses>,
		"start" | "backend" | "activeFamilies" | "workerStatus" | "resolveApproval" | "hostConnection" | "close"
	> &
		Partial<Pick<ReturnType<typeof createDurableProcesses>, "startInternalInput">>;
	describeApproval?: DesktopApprovalBinding["describe"];
}

function inRoot(root: string, path: string) {
	const child = relative(root, path);
	return child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}
function isDurableRow(row: SessionHistoryInfo): row is DurableCatalogRow {
	return (
		"familyId" in row && typeof row.familyId === "string" && "familyPath" in row && typeof row.familyPath === "string"
	);
}

export type BindManagedSession = (
	assembly: RuntimeHostSessionAssembly,
	revision: string,
	connection: AbortSignal,
) => void;

export function bindDesktopDurableProject(
	project: DesktopDurableProject,
	base: RuntimeHostOptions,
	bindManagedSession?: BindManagedSession,
) {
	const { cwd, directory, creationPaused } = project;
	function requireCreation() {
		if (creationPaused?.aborted) throw new Error(mainT("runtime.managedCreationPaused"));
	}
	if (
		normalizeProjectCwd(cwd, resolve) !== cwd ||
		(isSshProjectUri(cwd) && !project.desktopText) ||
		resolve(directory) !== directory
	)
		throw new Error("Invalid Desktop project binding");
	const remote = isSshProjectUri(cwd);
	const sameProject = (path: string | undefined) =>
		!!path && (remote || isSshProjectUri(path) ? cwd === path : relative(cwd, path) === "");
	function scopeFor(id: string) {
		const scope = project.resolveScope(id);
		if (scope && (scope.family !== id || scope.cwd !== cwd || !scope.revision || !scope.agentId || !scope.subject))
			throw new Error("Invalid Durable scope");
		return scope;
	}
	// 新建仅保留本次分配的授权。原路径必须通过同一存储端重新核验。
	const pending = new Map<string, DurableProcessScope | undefined>();
	const desktop = project.desktopText;
	const selecting = new Set<string>();
	function desktopSession(projectCwd: string, path?: string) {
		if (!desktop) return;
		if (!sameProject(projectCwd) || path?.toLowerCase().endsWith(".jsonl"))
			throw runtimeError("INVALID_REQUEST", "Unowned Desktop session path", false);
		if (projectCwd !== cwd) throw new Error("Invalid desktop project root");
		if (!path) requireCreation();
		return async (mode: string = "work") => {
			if (path !== undefined) {
				const row = await lookup(path);
				if (!row || !trusted(row) || !project.allowsTextInteraction?.(row.id))
					throw new Error("Invalid desktop session");
				return { id: row.id };
			}
			requireCreation();
			// 普通项目不再为了选 ID 而打开全部历史；两条路径仍由 sessions 在跨进程预留下核验冲突。
			let id: string | undefined;
			if (desktop.issueFamily) {
				desktop.verify();
				if (mode !== "work" && mode !== "coding") throw new Error("Unsupported project mode");
				id = desktop.issueFamily(mode);
				if (!project.allowsTextInteraction?.(id) || selecting.has(id) || pending.has(id))
					throw new Error("Invalid desktop project allocation");
			} else {
				await project.prepareDirectory(true);
				const occupied = new Set((await sessions.catalog.listSessions(cwd, directory)).map((row) => row.id));
				requireCreation();
				id = desktop.families.find(
					(id) =>
						!occupied.has(id) && !selecting.has(id) && !pending.has(id) && project.allowsTextInteraction?.(id),
				);
				if (!id) throw new Error("Desktop session allocation unavailable");
			}
			selecting.add(id);
			return { id, release: () => selecting.delete(id) };
		};
	}
	let reopening = 0;
	const switching = new Set<string>();
	const sessionBusyError = () => runtimeError("SESSION_BUSY", "Session family is still in use", true);
	function verifyAllocation(id: string) {
		const original = pending.get(id);
		const current = scopeFor(id);
		if (
			!pending.has(id) ||
			original?.subject !== current?.subject ||
			original?.agentId !== current?.agentId ||
			original?.revision !== current?.revision
		)
			throw new Error("Desktop session binding changed");
		if (!original) throw new Error("Untrusted Desktop session");
	}
	async function create(
		config: SessionConfig,
		admit: (input: SessionConfig) => Promise<{ sessionId: string }>,
		release: (id: string) => Promise<void>,
		disposeResident?: (id: string) => Promise<void>,
	) {
		const path = config.sessionPath?.trim();
		if (path && inRoot(directory, path) && !path.toLowerCase().endsWith(".jsonl")) {
			// 查权到原写者就绪之间还没有活动视图，也不能把目录判为空闲。
			reopening++;
			try {
				const prepared = await prepare(config);
				const id = prepared.sessionId;
				if (!id || !desktop?.storageFamily) return await admit(prepared);
				const storage = desktop.storageFamily(id);
				if (switching.has(storage)) throw sessionBusyError();
				const family = controller
					.activeFamilies()
					.find((item) => item.rows.some((row) => row.id === id && row.path === path));
				if (!family || family.activeId === id) return await admit(prepared);
				// 只有本地交互窗口能交还驻留写者；查看器、远程和普通重开不能靠读取抢占它。
				desktop.verify();
				if (!disposeResident || desktop.storageFamily(family.activeId) !== storage || !family.canHandoff())
					throw sessionBusyError();
				switching.add(storage);
				try {
					await disposeResident(family.activeId);
					desktop.verify();
					return await admit(await prepare(prepared));
				} finally {
					switching.delete(storage);
				}
			} finally {
				reopening--;
			}
		}
		if (path || !sameProject(config.cwd))
			throw runtimeError("INVALID_REQUEST", "Unowned Desktop session path", false);
		requireCreation();
		const id = config.sessionId ?? project.batch?.family ?? randomUUID();
		if (project.batch && id !== project.batch.family) throw new Error("Invalid batch session ID");
		if (pending.has(id)) throw new Error("Desktop session creation pending");
		pending.set(id, undefined);
		try {
			const source = scopeFor(id);
			// 既有族按路径恢复；新族不得由窗口或调用方指定一个可重算的 ID 代替本次分配。
			if (desktop?.issueFamily && source && !selecting.has(id)) throw new Error("Missing desktop allocation");
			pending.set(id, source && Object.freeze({ ...source }));
			const input = await prepare({ ...config, sessionId: id });
			// 完成模式和任务策略检查后再建立专属根。重开只走已有路径，不能凭失败回执重建目录。
			if (project.batch && basename(directory) === id) {
				const parent = dirname(directory);
				if ((await realpath(parent)) !== parent) throw new Error("Invalid batch session binding");
				await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
					if (error.code !== "EEXIST") throw error;
				});
				if ((await realpath(directory)) !== directory || (await readdir(directory)).length !== 0)
					throw new Error("Invalid batch session binding");
			}
			requireCreation();
			verifyAllocation(id);
			await project.prepareDirectory(true);
			requireCreation();
			verifyAllocation(id);
			const result = await admit(input);
			try {
				verifyAllocation(id);
			} catch (error) {
				try {
					await release(result.sessionId);
				} catch (rollback) {
					throw new AggregateError([error, rollback], "Desktop session rollback failed");
				}
				throw error;
			}
			return result;
		} finally {
			pending.delete(id);
		}
	}
	const approvals = desktopDurableApprovals({
		resolveScope: scopeFor,
		describe: (item, context) => project.describeApproval?.(item, context),
		resolveApproval: (item, allowed, epoch, family) => controller.resolveApproval(item, allowed, epoch, family),
		onUnavailable: () => getAppLogger("agent-runtime").warn("Durable approval unavailable"),
	});
	const controller = project.connect(approvals.handlers);
	let starting: Promise<void> | undefined;
	const durable: RuntimeHostSessionBackend = {
		async createAssembly(request) {
			starting ??= controller.start();
			await starting;
			if (!request.sessionPath) verifyAllocation(request.sessionId!);
			const assembly = await controller.backend.createAssembly(request).catch(async (cause: unknown) => {
				// 私有协议刻意不传递底层错误；不能把一次挂接失败解释为原操作失败。
				if (
					request.sessionPath &&
					cause instanceof DurableProtocolError &&
					cause.source === "worker" &&
					cause.code === "failed"
				) {
					// 失败的挂接已回滚。只读副本检查不能替代原错误，更不能触发再次挂接。
					if (!remote && request.sessionId && desktop?.reportPending) {
						try {
							await desktop.reportPending(request.sessionId, request.sessionPath);
						} catch {
							getAppLogger("agent-runtime").warn("Durable pending operation summary unavailable");
						}
					}
					throw new Error(mainT("runtime.managedRecoveryBlocked"), { cause });
				}
				throw cause;
			});
			if (bindManagedSession) {
				try {
					const id = assembly.lifecycle.sessionId;
					const revision = scopeFor(id)?.revision;
					const connection = controller.hostConnection(id);
					if (revision && connection && !connection.aborted) bindManagedSession(assembly, revision, connection);
				} catch {
					// 观测故障不能让已取得的写者失去释放入口，也不记录工作区和主体。
					getAppLogger("agent-runtime").warn("Durable session observation unavailable");
				}
			}
			if (!creationPaused && !project.automation) return assembly;
			const { corePorts, lifecycle, historyController } = assembly;
			return {
				...assembly,
				...(creationPaused && {
					historyController: {
						...historyController,
						async forkSession(entryId: string) {
							requireCreation();
							return historyController.forkSession(entryId);
						},
					},
				}),
				...(project.automation && {
					corePorts: {
						...corePorts,
						turnControl: project.automation.guard(lifecycle.sessionId, corePorts.turnControl),
					},
				}),
			};
		},
	};
	let sessions: ReturnType<typeof createDurableSessionDirectory>;
	async function lookup(path: string, readOnly = false) {
		if (!inRoot(directory, path)) return undefined;
		const row = await sessions.resolveDurable(path, { readOnly });
		if (!row) throw runtimeError("INVALID_REQUEST", "Unowned Desktop session path", false);
		if (row.path !== path || row.cwd !== cwd) throw new Error("Conflicting Desktop session ownership");
		if (project.canAccessDurable && !project.canAccessDurable(row.id)) {
			if (!readOnly) throw new Error("Desktop session revoked");
			return durableOwnershipRow(row);
		}
		return row;
	}
	function trusted(row: DurableCatalogRow) {
		if (desktop?.storageFamily && desktop.storageFamily(row.id) !== row.familyId) return;
		const scope = scopeFor(row.id);
		return scope && scope.agentId === row.agentId ? scope : undefined;
	}
	async function prepare(config: SessionConfig): Promise<SessionConfig> {
		const path = config.sessionPath?.trim();
		const row = path ? await lookup(path) : undefined;
		const id = row?.id ?? config.sessionId;
		if (
			project.batch &&
			(row || sameProject(config.cwd)) &&
			(!project.batch.matches(config) || id !== project.batch.family || !scopeFor(id))
		)
			throw new Error("Invalid batch session binding");
		const scope = row
			? trusted(row)
			: !path && sameProject(config.cwd) && id
				? pending.get(id)
				: id
					? scopeFor(id)
					: undefined;
		if (!scope || (path && !row)) throw new Error("Untrusted Desktop session");
		if (
			(config.sessionId !== undefined && config.sessionId !== id) ||
			config.cwd !== cwd ||
			(config.sessionDir !== undefined && config.sessionDir !== directory) ||
			config.sessionPath !== path ||
			config.agentDir !== undefined ||
			(!project.batch && config.env !== undefined) ||
			config.model !== undefined ||
			config.thinkingLevel !== undefined ||
			(config.agent &&
				(config.agent.id !== scope.agentId ||
					(Object.keys(config.agent).some((k) => k !== "id") && !project.acceptsAgent?.(config.agent, scope))))
		)
			throw new Error("Unsupported Desktop session binding");
		if (project.canAccessDurable && !project.canAccessDurable(scope.family))
			throw new Error("Desktop session revoked");
		const mode = config.executionMode ?? (await (base.getDefaultExecutionMode?.() ?? "sandbox"));
		if (mode !== "sandbox") throw new Error("Unsupported Durable execution mode");
		// 独占批次环境已按固定策略交给 Host 和 Worker，不将请求中的环境透传到通用执行口。
		return { ...config, env: undefined, sessionId: id, sessionDir: directory, executionMode: mode };
	}
	const catalog: RuntimeSessionCatalog = {
		ownsSession: async (path) => !!(await lookup(path)),
		async listProjects() {
			const count = (await this.listSessions(cwd, directory)).length;
			return count ? [{ cwd, sessionCount: count }] : [];
		},
		async listSessions(projectCwd, dir) {
			if (projectCwd !== cwd || (dir !== undefined && dir !== directory)) return [];
			const verified = await sessions.catalog.listSessions(cwd, directory);
			return verified.filter(isDurableRow);
		},
		renameSession: async () => {
			throw new Error("Offline rename unavailable");
		},
		deleteSessionArtifacts: async () => {
			throw new Error("Family deletion unavailable");
		},
	};
	const options = {
		...base,
		sessionBackend: undefined,
		createSessionBackend() {
			sessions = project.createDirectory({
				cwd,
				directory,
				readDurable: project.readDurable,
				readDurableWindow: project.readDurableWindow,
				listDurable: project.listDurable,
				isDurableFamilyReserved: project.isDurableFamilyReserved,
				onUnavailable: project.onUnavailable,
				canAccessDurable: project.canAccessDurable,
				durable,
				activeFamilies: controller.activeFamilies,
				// 预留内最后一次选路是派发边界。派发以后的绑定复核不能因停发否认已发布的会话。
				requireCreation(id) {
					requireCreation();
					verifyAllocation(id);
				},
			});
			return {
				createAssembly: sessions.backend.createAssembly,
				async dispose() {
					approvals.dispose();
					await controller.close();
				},
			};
		},
		async resolveSessionPath({ sessionPath }) {
			if (!(await lookup(sessionPath))) throw runtimeError("INVALID_REQUEST", "Unowned Desktop session path", false);
			return sessionPath;
		},
		sessionCatalog: catalog,
		sessionAccessResolver: {
			async resolve(path) {
				// 目录不完整时，已验证路径仍能只读展示，但不得据此授权恢复或写入。
				if (inRoot(directory, path) && !path.toLowerCase().endsWith(".jsonl")) {
					const { durable, access } = await sessions.inspectAccess(path);
					if (!durable) throw runtimeError("INVALID_REQUEST", "Unowned Desktop session path", false);
					return { ...access, resume: access.resume && !!trusted(durable) };
				}
				throw runtimeError("INVALID_REQUEST", "Unowned Desktop session path", false);
			},
		},
	} satisfies RuntimeHostOptions;
	return {
		options,
		create,
		textOnly: project.textOnly === true,
		isOpening: () => !!(pending.size || selecting.size || reopening),
		contains: (path: string) => inRoot(directory, path),
		lookup: (path: string) => lookup(path, true),
		desktopSession,
		interactionPolicy(id: string) {
			if (!scopeFor(id) || !project.allowsTextInteraction?.(id)) return;
			return {
				mode: desktop?.modeFor?.(id) ?? "work",
				forkDisabled: !!creationPaused?.aborted || !desktop?.canFork?.(id),
			};
		},
		captureAnnotation(id: string, path: string, modelKey: string, current: () => void) {
			const scope = scopeFor(id);
			const connection = controller.hostConnection(id);
			const family = controller.activeFamilies().find((entry) => entry.activeId === id);
			const row = family?.rows.find((entry) => entry.id === id && entry.path === path);
			if (!desktop?.annotation || !scope || !connection || !row || !trusted(row) || row.bound === false || remote)
				return;
			const check = () => {
				connection.throwIfAborted();
				if (
					controller.hostConnection(id) !== connection ||
					!project.allowsTextInteraction?.(id) ||
					family?.available?.() === false
				)
					throw new Error("Inactive annotation source");
				desktop.verify();
				current();
			};
			check();
			return desktop.annotation({
				path,
				familyPath: row.familyPath,
				modelKey,
				scope,
				connection,
				check,
				requireCreation,
			});
		},
		captureGoalStart(id: string) {
			if (!scopeFor(id)) return;
			const connection = controller.hostConnection(id);
			return async () => {
				if (!desktop || !connection || !controller.startInternalInput || !project.allowsTextInteraction?.(id))
					throw new Error("Goal startup unavailable");
				desktop.verify();
				await controller.startInternalInput(id, connection);
			};
		},
		desktopModel: (id: string) =>
			desktop?.families.includes(id) || (desktop?.issueFamily && scopeFor(id)) ? desktop : undefined,
		async listForSearch(projectCwd: string) {
			if (project.batch || projectCwd !== cwd) return [];
			const rows = await catalog.listSessions(cwd, directory);
			return rows.filter(
				(row) =>
					isDurableRow(row) && row.bound !== false && trusted(row) && (project.canAccessDurable?.(row.id) ?? true),
			);
		},
		scopeFor,
		active: controller.activeFamilies,
		activeId(path: string) {
			for (const family of controller.activeFamilies()) {
				if (family.available?.() === false) continue;
				const row = family.rows.find((item) => item.id === family.activeId && item.path === path);
				if (row && trusted(row) && (project.canAccessDurable?.(row.id) ?? true)) return row.id;
			}
			return undefined;
		},
		protectedRoots() {
			// 初始化回滚尚未确认时可能还没有首份会话视图，以监督器绑定为准。
			return pending.size ||
				selecting.size ||
				reopening ||
				controller.workerStatus().some((slot) => slot.bindings > 0)
				? remote
					? [directory]
					: [cwd, directory]
				: [];
		},
		historySignal: project.historySignal,
		delegateApproval(family: string, pairing: string, offer: MobileApprovalOffer) {
			const grant = project.mobileApproval?.(family, pairing);
			if (!grant || !scopeFor(family) || !project.allowsTextInteraction?.(family)) return;
			const connection = controller.hostConnection(family);
			if (!connection) return;
			return approvals.delegate(family, connection, (request, signal, decide) => {
				if (request.toolName !== grant.tool || grant.signal.aborted) return;
				offer(
					request,
					AbortSignal.any([signal, grant.signal, connection]),
					(allowed) =>
						!grant.signal.aborted &&
						controller.hostConnection(family) === connection &&
						project.allowsTextInteraction?.(family) === true &&
						decide(allowed),
				);
			});
		},
		automationFor(projectCwd: string) {
			const policy = project.automation;
			if (!sameProject(projectCwd) || !policy) return undefined;
			return { prepare: policy.prepare.bind(null, controller.hostConnection) };
		},
		batchDirectory(id: string, workspace: string, parent: string) {
			if (!project.batch) throw new Error("Invalid batch session binding");
			if (
				project.batch.family !== id ||
				workspace !== cwd ||
				!scopeFor(id) ||
				(directory !== parent && (dirname(directory) !== parent || basename(directory) !== id))
			)
				throw new Error("Invalid batch session binding");
			if (project.canAccessDurable && !project.canAccessDurable(id)) throw new Error("Desktop session revoked");
			return directory;
		},
		batchOutputs: (id: string) => (project.batch?.family === id ? project.batch.outputs : undefined),
		assertBatchSelection(id: string, sourcePath: string, modelKey?: string, skillName?: string) {
			if (project.batch?.family !== id || !project.batch.acceptsSelection(sourcePath, modelKey, skillName))
				throw new Error("Unsupported Durable product input");
		},
		async readHistoryPage(path: string, request: { limit: number; before?: string }) {
			if (!inRoot(directory, path) || path.toLowerCase().endsWith(".jsonl"))
				throw new Error("Unverified managed session path");
			return sessions.readHistoryPage(path, request);
		},
		async readHistory(path: string, tail?: number) {
			if (!inRoot(directory, path) || path.toLowerCase().endsWith(".jsonl"))
				throw runtimeError("INVALID_REQUEST", "Unowned Desktop session path", false);
			return sessions.readHistory(path, { tail });
		},
	};
}
