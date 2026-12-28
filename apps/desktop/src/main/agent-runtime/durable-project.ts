import { randomUUID } from "node:crypto";
import { mkdir, readdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fromPortableTengenPath } from "@tengen/action-rpc";
import { legacyCodingAgentSessionShardPath, portableCodingAgentSessionShardPath } from "@tengen/coding-agent/bootstrap";
import {
	CompositeRuntimeSessionCatalog,
	type RuntimeHostOptions,
	type RuntimeHostSessionBackend,
	type RuntimeSessionCatalog,
	runtimeError,
	type SessionConfig,
	type SessionHistoryInfo,
} from "@tengen/runtime-core";
import { importDesktopHistoricalSession } from "@tengen/runtime-desktop";
import type {
	createDurableProcesses,
	createMixedSessionDirectory,
	DurableCatalogRow,
	DurableHandlers,
	DurableProcessScope,
	MixedDirectoryOptions,
} from "@tengen/runtime-node/durable";
import { DurableProtocolError, durableOwnershipRow } from "@tengen/runtime-node/durable";
import { isSshProjectUri, normalizeProjectCwd } from "@tengen/ssh-transport";
import { mainT } from "../i18n/index.js";
import type { KnowledgeRecords } from "../knowledge/managed-records.js";
import { getAppLogger } from "../logger.js";
import type { CoexistBatch } from "./coexist-batch.js";
import { type DesktopApprovalBinding, desktopDurableApprovals, type MobileApprovalOffer } from "./durable-approvals.js";
import type { bindAutomation } from "./durable-automation.js";
import { reportKernelResume } from "./durable-control-summary.js";
import type { ProjectToolSources } from "./managed-tool-bridge.js";

/** 仅受信宿主可注入，Main 不引入 Pi、SQLite 或生产凭证。 */
export interface DesktopDurableProject
	extends Pick<
		MixedDirectoryOptions,
		| "cwd"
		| "directory"
		| "listDurable"
		| "readDurable"
		| "isDurableFamilyReserved"
		| "onUnavailable"
		| "canAccessDurable"
	> {
	createDirectory: typeof createMixedSessionDirectory;
	/** 只限制本次启动，不写入会话绑定。已有格式仍经原后端打开。 */
	readonly creationPaused?: AbortSignal;
	readonly knowledgeRecords?: KnowledgeRecords;
	attachToolSources?(sources: ProjectToolSources): void;
	readonly batchRecords?: Pick<CoexistBatch, "owns" | "lookup" | "read" | "signal">;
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

export function bindDesktopDurableProject(project: DesktopDurableProject, base: RuntimeHostOptions) {
	const { cwd, directory, creationPaused } = project;
	function requireCreation() {
		if (creationPaused?.aborted) throw new Error(mainT("runtime.managedCreationPaused"));
	}
	if (
		normalizeProjectCwd(cwd, resolve) !== cwd ||
		(isSshProjectUri(cwd) && !project.desktopText) ||
		resolve(directory) !== directory ||
		(base.sessionBackend && base.createSessionBackend) ||
		(!base.sessionBackend && !base.createSessionBackend)
	)
		throw new Error("Invalid Desktop project binding");
	const remote = isSshProjectUri(cwd);
	const sameProject = (path: string | undefined) =>
		!!path && (remote || isSshProjectUri(path) ? cwd === path : relative(cwd, path) === "");
	const normal = base.sessionCatalog;
	function scopeFor(id: string) {
		const scope = project.resolveScope(id);
		if (scope && (scope.family !== id || scope.cwd !== cwd || !scope.revision || !scope.agentId || !scope.subject))
			throw new Error("Invalid Durable scope");
		return scope;
	}
	// 只保留一次新建调用的路由授权，绝不缓存可执行输入；跨进程 ID 排他仍由混合目录负责。
	const pending = new Map<string, DurableProcessScope | undefined>();
	const desktop = project.desktopText;
	const selecting = new Set<string>();
	function desktopSession(projectCwd: string, path?: string) {
		if (!desktop || !sameProject(projectCwd) || path?.toLowerCase().endsWith(".jsonl")) return;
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
			// 普通项目不再为了选 ID 而打开全部历史；两条路径仍由 mixed 在跨进程预留下核验冲突。
			let id: string | undefined;
			if (desktop.issueFamily) {
				desktop.verify();
				if (mode !== "work" && mode !== "coding") throw new Error("Unsupported project mode");
				id = desktop.issueFamily(mode);
				if (!project.allowsTextInteraction?.(id) || selecting.has(id) || pending.has(id))
					throw new Error("Invalid desktop project allocation");
			} else {
				const occupied = new Set((await mixed.catalog.listSessions(cwd, directory)).map((row) => row.id));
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
	function destination(id: string) {
		const original = pending.get(id);
		const current = scopeFor(id);
		if (
			!pending.has(id) ||
			original?.subject !== current?.subject ||
			original?.agentId !== current?.agentId ||
			original?.revision !== current?.revision
		)
			throw new Error("Desktop session binding changed");
		return original ? "durable" : "kernel";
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
		if (path || !sameProject(config.cwd)) return admit(await prepare(config));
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
			destination(id);
			const result = await admit(input);
			try {
				destination(id);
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
			if (!request.sessionPath && destination(request.sessionId!) !== "durable")
				throw new Error("Invalid Desktop session binding");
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
	let mixed: ReturnType<typeof createMixedSessionDirectory>;
	async function verifyDurableRead(path: string) {
		if (await normal?.ownsSession(path)) throw new Error("Conflicting Desktop session ownership");
	}
	async function lookup(path: string, readOnly = false) {
		if (!inRoot(directory, path)) return undefined;
		const row = await mixed.resolveDurable(path, { readOnly });
		if (!row) {
			if (!path.toLowerCase().endsWith(".jsonl")) throw new Error("Unowned Desktop session path");
			return undefined;
		}
		if (row.path !== path || row.cwd !== cwd) throw new Error("Conflicting Desktop session ownership");
		await verifyDurableRead(path);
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
		if ((row && !scope) || (scope && path && !row)) throw new Error("Untrusted Desktop session");
		if (!scope) {
			if (!path && sameProject(config.cwd)) {
				if (remote) throw new Error("Managed remote session required");
				if (config.cwd !== cwd || (config.sessionDir !== undefined && config.sessionDir !== directory))
					throw new Error("Invalid Desktop session directory");
				return { ...config, sessionId: config.sessionId ?? randomUUID(), sessionDir: directory };
			}
			if (!path && config.sessionDir && inRoot(directory, config.sessionDir))
				throw new Error("Invalid Desktop project");
			return config;
		}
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
			const verified = await mixed.catalog.listSessions(cwd, directory);
			const rows = verified.filter(isDurableRow);
			for (const row of rows)
				if (await normal?.ownsSession(row.path)) throw new Error("Conflicting Desktop session ownership");
			// 未指定目录时，原 Legacy 目录只枚举按绝对路径编码的分片。只补已核实的便携分片旧源。
			if (
				!normal ||
				dir !== undefined ||
				!desktop?.issueFamily ||
				remote ||
				directory !== portableCodingAgentSessionShardPath(cwd) ||
				directory === legacyCodingAgentSessionShardPath(cwd)
			)
				return rows;
			const legacy = new Map(
				verified
					.filter((row) => !isDurableRow(row) && !/\.conversation\.jsonl$/i.test(row.path))
					.map((row) => [row.path, row.id]),
			);
			if (!legacy.size) return rows;
			const originals = await normal.listSessions(cwd, directory);
			const missing = originals.filter(
				(row) => legacy.get(row.path) === row.id && fromPortableTengenPath(row.cwd) === cwd,
			);
			return [...rows, ...missing.map((row) => ({ ...row, cwd }))];
		},
		renameSession: async () => {
			throw new Error("Offline rename unavailable");
		},
		deleteSessionArtifacts: async () => {
			throw new Error("Family deletion unavailable");
		},
	};
	// 普通目录的查权与合并可能跨过撤权点；交付前按当前授权重新投影。
	const combined = normal
		? new CompositeRuntimeSessionCatalog([catalog, normal], base.pathServices?.normalize)
		: catalog;
	const options: RuntimeHostOptions = {
		...base,
		sessionBackend: undefined,
		createSessionBackend(context) {
			const kernel = base.createSessionBackend?.(context) ?? base.sessionBackend!;
			mixed = project.createDirectory({
				cwd,
				directory,
				readDurable: project.readDurable,
				listDurable: project.listDurable,
				isDurableFamilyReserved: project.isDurableFamilyReserved,
				onUnavailable: project.onUnavailable,
				canAccessDurable: project.canAccessDurable,
				verifyDurableRead,
				kernel,
				durable,
				activeFamilies: controller.activeFamilies,
				// 预留内最后一次选路是派发边界。派发以后的绑定复核不能因停发否认已发布的会话。
				newSessions(id) {
					requireCreation();
					return destination(id);
				},
			});
			const backend: RuntimeHostSessionBackend = {
				async createAssembly(request) {
					if (request.sessionPath) {
						const row = await lookup(request.sessionPath);
						if (row) {
							if (!trusted(row)) throw new Error("Missing Desktop binding");
							return mixed.backend.createAssembly(request);
						}
						if (request.sessionId && scopeFor(request.sessionId)) throw new Error("Invalid Desktop ownership");
					} else if (request.cwd === cwd) return mixed.backend.createAssembly(request);
					const assembly = await kernel.createAssembly(request);
					if (request.sessionPath && inRoot(directory, request.sessionPath)) reportKernelResume();
					return assembly;
				},
				async dispose() {
					approvals.dispose();
					try {
						await controller.close();
					} finally {
						if (base.createSessionBackend) await kernel.dispose?.();
					}
				},
			};
			return backend;
		},
		async resolveSessionPath(request) {
			const { sessionPath, sessionDir } = request;
			if (await lookup(sessionPath)) return sessionPath;
			if (inRoot(directory, sessionPath)) {
				// 不能先走普通导入再核对：RuntimeHost 在创建后端前就会按目标路径复用会话。
				if (!(await mixed.catalog.ownsSession(sessionPath))) throw new Error("Unowned Desktop session path");
				if (/\.conversation\.jsonl$/i.test(sessionPath)) return sessionPath;
				return importDesktopHistoricalSession(request, mixed.migrateLegacy);
			}
			// 旧源和发布目录都可能经外部目录联接指回本项目。其他项目首次导入时目标根可以尚不存在。
			const target = resolve(sessionDir ?? dirname(sessionPath));
			for (const path of [sessionPath, target]) {
				if (inRoot(directory, path)) throw new Error("Invalid Desktop session directory");
				const physical = await realpath(path).catch((error: NodeJS.ErrnoException) => {
					if (error.code !== "ENOENT") throw error;
					return undefined;
				});
				if (physical && inRoot(directory, physical)) throw new Error("Invalid Desktop session directory");
			}
			return base.resolveSessionPath?.(request) ?? sessionPath;
		},
		sessionCatalog: {
			ownsSession: (path) => combined.ownsSession(path),
			listProjects: () => combined.listProjects(),
			async listSessions(cwd, root) {
				const rows = await combined.listSessions(cwd, root);
				return rows.map((row) =>
					isDurableRow(row) && project.canAccessDurable && !project.canAccessDurable(row.id)
						? durableOwnershipRow(row)
						: row,
				);
			},
			renameSession: (path, name) => combined.renameSession(path, name),
			deleteSessionArtifacts: (path) => combined.deleteSessionArtifacts(path),
		},
		sessionAccessResolver: {
			async resolve(path) {
				// 目录不完整时，已验证路径仍能只读展示，但不得据此授权恢复或写入。
				if (inRoot(directory, path) && !path.toLowerCase().endsWith(".jsonl")) {
					const { durable, access } = await mixed.inspectAccess(path);
					if (!durable) throw new Error("Unowned Desktop session path");
					return { ...access, resume: access.resume && !!trusted(durable) };
				}
				await lookup(path, true);
				const original = await base.sessionAccessResolver?.resolve(path);
				if (!original || !inRoot(directory, path)) return original;
				if (!(await mixed.inspectAccess(path)).originalWritable)
					return { ...original, resume: false, rename: false, delete: false };
				return original;
			},
		},
	};
	return {
		options,
		create,
		lookup: (path: string) => lookup(path, true),
		desktopSession,
		handoffBinding(projectCwd: string) {
			if (remote || creationPaused?.aborted || projectCwd !== cwd || !desktop?.issueFamily) return;
			return () => {
				requireCreation();
				desktop.verify();
			};
		},
		interactionPolicy(id: string) {
			if (!scopeFor(id) || !project.allowsTextInteraction?.(id)) return;
			return {
				mode: desktop?.modeFor?.(id) ?? "work",
				forkDisabled: !!creationPaused?.aborted || !desktop?.canFork?.(id),
			};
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
			if (!project.batch) return parent;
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
		async readHistory(path: string, tail?: number) {
			if (!inRoot(directory, path)) return undefined;
			if (path.toLowerCase().endsWith(".jsonl")) return undefined;
			return mixed.readHistory(path, { tail });
		},
	};
}
