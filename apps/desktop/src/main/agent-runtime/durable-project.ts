import { randomUUID } from "node:crypto";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
	CompositeRuntimeSessionCatalog,
	type RuntimeHostOptions,
	type RuntimeHostSessionBackend,
	type RuntimeSessionCatalog,
	type SessionConfig,
	type SessionHistoryInfo,
} from "@tengen/runtime-core";
import type {
	createDurableProcesses,
	createMixedSessionDirectory,
	DurableCatalogRow,
	DurableHandlers,
	DurableProcessScope,
	MixedDirectoryOptions,
} from "@tengen/runtime-node/durable";
import { getAppLogger } from "../logger.js";
import { type DesktopApprovalBinding, desktopDurableApprovals } from "./durable-approvals.js";

/** 仅受信宿主可注入，Main 不引入 Pi、SQLite 或生产凭证。 */
export interface DesktopDurableProject
	extends Pick<
		MixedDirectoryOptions,
		"cwd" | "directory" | "listDurable" | "readDurable" | "isDurableFamilyReserved" | "onUnavailable"
	> {
	createDirectory: typeof createMixedSessionDirectory;
	resolveScope(sessionId: string): DurableProcessScope | undefined;
	/** 配置必须由产品绑定确认，不能将未知 Profile、工具或策略直接丢弃后执行。 */
	acceptsAgent?(selection: NonNullable<SessionConfig["agent"]>, scope: DurableProcessScope): boolean;
	/** 只创建新监督器；启动、失败回滚和关闭均由本组合根拥有。 */
	connect(
		handlers: DurableHandlers,
	): Pick<
		ReturnType<typeof createDurableProcesses>,
		"start" | "backend" | "activeFamilies" | "resolveApproval" | "close"
	>;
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
	const { cwd, directory } = project;
	if (
		resolve(cwd) !== cwd ||
		resolve(directory) !== directory ||
		(base.sessionBackend && base.createSessionBackend) ||
		(!base.sessionBackend && !base.createSessionBackend)
	)
		throw new Error("Invalid Desktop project binding");
	const sameProject = (path: string | undefined) => !!path && relative(cwd, path) === "";
	const normal = base.sessionCatalog;
	function scopeFor(id: string) {
		const scope = project.resolveScope(id);
		if (scope && (scope.family !== id || scope.cwd !== cwd || !scope.revision || !scope.agentId || !scope.subject))
			throw new Error("Invalid Durable scope");
		return scope;
	}
	// 只保留一次新建调用的路由授权，绝不缓存可执行输入；跨进程 ID 排他仍由混合目录负责。
	const pending = new Map<string, DurableProcessScope | undefined>();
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
	) {
		if (config.sessionPath?.trim() || !sameProject(config.cwd)) return admit(await prepare(config));
		const id = config.sessionId ?? randomUUID();
		if (pending.has(id)) throw new Error("Desktop session creation pending");
		pending.set(id, undefined);
		try {
			const source = scopeFor(id);
			pending.set(id, source && Object.freeze({ ...source }));
			const input = await prepare({ ...config, sessionId: id });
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
			return controller.backend.createAssembly(request);
		},
	};
	let mixed: ReturnType<typeof createMixedSessionDirectory>;
	async function lookup(path: string, readOnly = false) {
		if (!inRoot(directory, path)) return undefined;
		const row = await mixed.resolveDurable(path, { readOnly });
		if (!row) {
			if (!path.toLowerCase().endsWith(".jsonl")) throw new Error("Unowned Desktop session path");
			return undefined;
		}
		if (row.path !== path || row.cwd !== cwd || (await normal?.ownsSession(path)))
			throw new Error("Conflicting Desktop session ownership");
		return row;
	}
	function trusted(row: DurableCatalogRow) {
		const scope = scopeFor(row.id);
		return scope && scope.agentId === row.agentId ? scope : undefined;
	}
	async function prepare(config: SessionConfig): Promise<SessionConfig> {
		const path = config.sessionPath?.trim();
		const row = path ? await lookup(path) : undefined;
		const id = row?.id ?? config.sessionId;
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
			config.env !== undefined ||
			config.model !== undefined ||
			config.thinkingLevel !== undefined ||
			(config.agent &&
				(config.agent.id !== scope.agentId ||
					(Object.keys(config.agent).some((k) => k !== "id") && !project.acceptsAgent?.(config.agent, scope))))
		)
			throw new Error("Unsupported Desktop session binding");
		const mode = config.executionMode ?? (await (base.getDefaultExecutionMode?.() ?? "sandbox"));
		if (mode !== "sandbox") throw new Error("Unsupported Durable execution mode");
		return { ...config, sessionId: id, sessionDir: directory, executionMode: mode };
	}
	const catalog: RuntimeSessionCatalog = {
		ownsSession: async (path) => !!(await lookup(path)),
		async listProjects() {
			const count = (await this.listSessions(cwd, directory)).length;
			return count ? [{ cwd, sessionCount: count }] : [];
		},
		async listSessions(projectCwd, dir) {
			if (projectCwd !== cwd || (dir !== undefined && dir !== directory)) return [];
			const rows = (await mixed.catalog.listSessions(cwd, directory)).filter(isDurableRow);
			for (const row of rows)
				if (await normal?.ownsSession(row.path)) throw new Error("Conflicting Desktop session ownership");
			return rows;
		},
		renameSession: async () => {
			throw new Error("Offline rename unavailable");
		},
		deleteSessionArtifacts: async () => {
			throw new Error("Family deletion unavailable");
		},
	};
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
				kernel,
				durable,
				activeFamilies: controller.activeFamilies,
				newSessions: destination,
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
					return kernel.createAssembly(request);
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
		resolveSessionPath: async (request) =>
			(await lookup(request.sessionPath))
				? request.sessionPath
				: (base.resolveSessionPath?.(request) ?? request.sessionPath),
		sessionCatalog: normal
			? new CompositeRuntimeSessionCatalog([catalog, normal], base.pathServices?.normalize)
			: catalog,
		sessionAccessResolver: {
			async resolve(path) {
				// 目录不完整时，已验证路径仍能只读展示，但不得据此授权恢复或写入。
				const row = await lookup(path, true);
				if (!row) {
					const original = await base.sessionAccessResolver?.resolve(path);
					if (!original || !inRoot(directory, path)) return original;
					if (!(await mixed.isOwnershipComplete()))
						return { ...original, resume: false, rename: false, delete: false };
					return original;
				}
				const access = await mixed.access.resolve(path);
				return access && { ...access, resume: access.resume && !!trusted(row), rename: false, delete: false };
			},
		},
	};
	return {
		options,
		create,
		lookup: (path: string) => lookup(path, true),
		scopeFor,
		active: controller.activeFamilies,
		async readHistory(path: string) {
			if (!inRoot(directory, path)) return undefined;
			if (path.toLowerCase().endsWith(".jsonl")) return undefined;
			const access = await mixed.access.resolve(path);
			if (!access?.readHistory || (await normal?.ownsSession(path))) throw new Error("Unverified session history");
			return mixed.readHistory(path);
		},
	};
}
