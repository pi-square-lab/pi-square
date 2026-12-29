import { createHash } from "node:crypto";
import { mkdir, realpath, rmdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type {
	HistoryEntry,
	RuntimeHostSessionBackend,
	RuntimeSessionAccessResolver,
	RuntimeSessionCatalog,
	SessionHistoryInfo,
} from "@pi-square/runtime-core";
import { observeDurable } from "../durable-diagnostics.js";
import {
	createHistoryPager,
	type DurableHistoryWindowRequest,
	type DurableHistoryWindowResult,
} from "./history-page.js";
import { checkHistoryTail } from "./history-tail.js";
import { ownershipRow } from "./ownership.js";

export type { DurableHistoryPage, DurableHistoryWindowRequest, DurableHistoryWindowResult } from "./history-page.js";

export interface DurableCatalogRow extends SessionHistoryInfo {
	/** 离线存储显式判定绑定不匹配时只保留归属，不能由宿主授权覆盖。 */
	bound?: boolean;
	familyId: string;
	familyPath: string;
}
export class IncompleteSessionOwnershipError extends Error {
	constructor() {
		super("Incomplete session ownership");
		this.name = "IncompleteSessionOwnershipError";
	}
}

type FamilyProblem = { familyPath: string; reason: "capacity" | "invalid" | "busy" };
export interface DurableDirectoryOptions {
	directory: string;
	cwd: string;
	requireCreation?(id: string): void;
	onUnavailable?(problem: FamilyProblem): void;
	durable: RuntimeHostSessionBackend;
	/** 由已绑定的存储端读取；活动族必须由持有租约的 Worker 提供，不能打开第二个连接。 */
	listDurable(
		directory: string,
		options: {
			activeFamilyPaths: string[];
			ownershipOnly: boolean;
			onUnavailable?: (problem: FamilyProblem) => void;
		},
	): Promise<readonly DurableCatalogRow[]>;
	isDurableFamilyReserved(directory: string, sessionId: string): Promise<boolean>;
	readDurable(row: DurableCatalogRow, tail?: number): Promise<readonly HistoryEntry[]>;
	/** 由原绑定的离线存储读取，不支持窗口时禁止全量读取后截取。 */
	readDurableWindow?(
		row: DurableCatalogRow,
		request: DurableHistoryWindowRequest,
	): Promise<DurableHistoryWindowResult>;
	/** 由受信宿主同步核对授权，活动和离线行共用，不能从目录归属推断访问权限。 */
	canAccessDurable?(id: string): boolean;
	/** 受管精确路径只读查询：宿主排除其他目录的认领。只在本目录确认归属后调用。 */
	verifyDurableRead?(path: string): Promise<void>;
	activeFamilies?(): readonly {
		rows: readonly DurableCatalogRow[];
		/** 活动写者尚未交锁，但其控制租约可能已撤销；不得拿目录身份代替正文或恢复授权。 */
		available?(): boolean;
		read(id: string, tail?: number): readonly HistoryEntry[];
		preview?(id: string, tail: number): Promise<readonly HistoryEntry[]>;
		historyLease?: string;
		readWindow?(id: string, request: DurableHistoryWindowRequest): Promise<DurableHistoryWindowResult>;
	}[];
}

type Owner = {
	row: DurableCatalogRow;
	online?: (tail?: number) => readonly HistoryEntry[] | Promise<readonly HistoryEntry[]>;
	historyLease?: string;
	readWindow?: (request: DurableHistoryWindowRequest) => Promise<DurableHistoryWindowResult>;
	available(): boolean;
};
function catalogRow(route: Owner) {
	return route.available() ? { ...route.row } : ownershipRow(route.row);
}
const canonical = (path: string) => (process.platform === "win32" ? path.toLowerCase() : path);

// 同一进程组可有多个目录实例。只登记本次重开的物理族根，不缓存旧行或写权限。
type Group = { reopening: Set<string>; version: number };
const groups = new WeakMap<NonNullable<DurableDirectoryOptions["activeFamilies"]>, Group>();

/** 只信任受管写者和经物理归属核验的离线族；不打开 JSONL 或旧索引。 */
export function createDurableSessionDirectory(options: DurableDirectoryOptions) {
	const { cwd, directory } = options;
	if (resolve(directory) !== directory) throw new Error("Invalid session directory");
	const { activeFamilies, canAccessDurable } = options;
	const permitted = (id: string) => !canAccessDurable || canAccessDurable(id) === true;
	const group = (activeFamilies && groups.get(activeFamilies)) ?? { reopening: new Set<string>(), version: 0 };
	if (activeFamilies) groups.set(activeFamilies, group);
	const { reopening } = group;
	const page = createHistoryPager();
	// 同轮列表查权共享同一份临时快照。写入准入必须在持有预留后重新核验，不能命中旧读。
	let inspecting: ReturnType<typeof scan> | undefined;
	function inspect() {
		inspecting ??= scan().finally(() => {
			inspecting = undefined;
		});
		return inspecting;
	}
	async function scan(ownershipOnly = true) {
		// 重开可能在同一次异步查询内开始并结束；仅比较在途路径会误用旧的离线归属。
		const version = group.version;
		const stale = () => version !== group.version;
		if ((await realpath(directory)) !== directory) throw new Error("Aliased session directory");
		const rows = new Map<string, Owner>();
		const ids = new Map<string, Owner>();
		const inventory = {
			durableRoots: 0,
			durableBranches: 0,
		};
		function add(owner: Owner) {
			const { id, path } = owner.row;
			const key = canonical(path);
			if (!id || id.trim() !== id || resolve(path) !== path || owner.row.cwd !== cwd || ids.has(id) || rows.has(key))
				throw new Error("Conflicting session ownership");
			if (
				dirname(dirname(owner.row.familyPath)) !== directory ||
				(path !== owner.row.familyPath && dirname(path) !== directory) ||
				/\.jsonl$/i.test(path)
			)
				throw new Error("Untrusted Durable family");
			ids.set(id, owner);
			rows.set(key, owner);
			if (id === owner.row.familyId) inventory.durableRoots++;
			else inventory.durableBranches++;
		}
		const activeFamilyPaths: string[] = [];
		for (const family of options.activeFamilies?.() ?? []) {
			const root = family.rows.find((row) => row.id === row.familyId && row.path === row.familyPath);
			if (!root) throw new Error("Missing Worker family root");
			activeFamilyPaths.push(root.path);
			for (const row of family.rows) {
				if (row.familyPath !== root.path || row.familyId !== root.id) throw new Error("Inconsistent Worker family");
				add({
					row,
					online: (tail) =>
						tail !== undefined && family.preview ? family.preview(row.id, tail) : family.read(row.id, tail),
					historyLease: family.historyLease,
					readWindow: family.readWindow?.bind(family, row.id),
					available: () => row.bound !== false && permitted(row.id) && (!family.available || family.available()),
				});
			}
		}
		// open 可能在持锁后才完成绑定；此时不能另取离线锁，也不能等首帧而阻塞绑定本身。
		const pending = [...reopening].filter(
			(path) => dirname(dirname(path)) === directory && !activeFamilyPaths.includes(path),
		);
		activeFamilyPaths.push(...pending);
		for (const familyPath of pending) options.onUnavailable?.({ familyPath, reason: "busy" });
		const problems: FamilyProblem[] = [];
		const offline = await options.listDurable(directory, {
			activeFamilyPaths,
			ownershipOnly,
			...(options.onUnavailable && {
				onUnavailable: (issue: FamilyProblem) => {
					problems.push({ ...issue });
					options.onUnavailable?.(issue);
				},
			}),
		});
		for (const row of offline)
			add({
				row,
				readWindow: options.readDurableWindow?.bind(options, row),
				available: () => row.bound !== false && permitted(row.id),
			});
		// 无法证明归属的族可能含有同 ID 分支；仍可按确切路径查看其余历史，但不能据此开放写入。
		const incomplete =
			pending.length > 0 ||
			problems.some(
				(issue) =>
					issue.reason !== "capacity" ||
					!offline.some((row) => row.familyPath === issue.familyPath && row.path === issue.familyPath),
			);
		const complete = () => !incomplete && !stale();
		function requireComplete() {
			if (!complete()) throw new IncompleteSessionOwnershipError();
		}
		function lookup(path: string) {
			const route = rows.get(canonical(path));
			if (stale() || (pending.length && route?.row.path !== path)) throw new IncompleteSessionOwnershipError();
			return route;
		}
		function owner(path: string, readOnly = false) {
			if (!readOnly) requireComplete();
			const found = lookup(path);
			if (found?.row.path !== path) throw new Error("Unowned session path");
			if (!readOnly && !found.available()) throw new Error("Worker binding unavailable");
			return found;
		}
		function visibleRows() {
			return stale() ? [] : [...rows.values()];
		}
		return { ids, complete, requireComplete, visibleRows, lookup, owner, inventory };
	}
	function scanPath(path: string, readOnly = false) {
		if (!path || resolve(path) !== path) throw new Error("Invalid session path");
		return readOnly ? inspect() : scan();
	}
	const catalog: RuntimeSessionCatalog = {
		async ownsSession(path) {
			return (await inspect()).lookup(path)?.row.path === path;
		},
		async listProjects() {
			const count = (await inspect()).visibleRows().length;
			return count ? [{ cwd, sessionCount: count }] : [];
		},
		async listSessions(project, dir) {
			if (project !== cwd || (dir !== undefined && dir !== directory))
				throw new Error("Untrusted session directory");
			try {
				const snapshot = await scan(false);
				const result = snapshot
					.visibleRows()
					.map(catalogRow)
					.sort((a, b) => b.modifiedAt - a.modifiedAt || a.id.localeCompare(b.id));
				// 只报告本次列表，不按查权、预览或新建次数累加。归属未知不能计作空目录。
				observeDurable(
					snapshot.complete()
						? { event: "directory_inventory", complete: true, ...snapshot.inventory }
						: { event: "directory_inventory", complete: false },
				);
				return result;
			} catch (error) {
				observeDurable({ event: "directory_inventory", complete: false });
				throw error;
			}
		},
		async renameSession(path) {
			(await scanPath(path)).owner(path);
			throw new Error("Offline rename unavailable");
		},
		async deleteSessionArtifacts(path) {
			(await scanPath(path)).owner(path);
			throw new Error("Family deletion unavailable");
		},
	};
	async function inspectPath(path: string) {
		const snapshot = await scanPath(path, true);
		snapshot.owner(path, true);
		await options.verifyDurableRead?.(path);
		// 宿主查权期间可能已完成整次重开，调用方必须在原快照上复核代次。
		return snapshot;
	}
	async function inspectAccess(path: string) {
		const snapshot = await inspectPath(path);
		const route = snapshot.owner(path, true);
		const readHistory = !!route.available();
		const writable = readHistory && snapshot.complete();
		return {
			access: { readHistory, resume: writable, rename: false, delete: false },
			durable: ownershipRow(route.row),
		};
	}
	const access: RuntimeSessionAccessResolver = {
		resolve: async (path) => (await inspectAccess(path)).access,
	};
	function requireSessionId(id: string | undefined): asserts id is string {
		if (!id?.trim() || id.trim() !== id) throw new Error("Invalid session root or ID");
	}
	// 先由存储端核实根，再取跨进程预留。派发未确认时保留现场，不能按失败重建。
	async function admit<T>(id: string, publish: () => Promise<T>) {
		function verify() {
			options.requireCreation?.(id);
			if (!permitted(id)) throw new Error("Worker binding unavailable");
		}
		verify();
		if (await options.isDurableFamilyReserved(directory, id)) throw new Error("Session identity unavailable");
		if ((await realpath(directory)) !== directory) throw new Error("Invalid session root or ID");
		const key = createHash("sha256").update(JSON.stringify(id)).digest("hex");
		const path = join(directory, `.session-admission-${key}`);
		await mkdir(path, { mode: 0o700 });
		let uncertain = false;
		try {
			const { ids, requireComplete } = await scan();
			requireComplete();
			if (ids.has(id) || (await options.isDurableFamilyReserved(directory, id)))
				throw new Error("Session identity unavailable");
			requireComplete();
			verify();
			uncertain = true;
			const result = await publish();
			uncertain = false;
			return result;
		} finally {
			if (!uncertain)
				await rmdir(path).catch(() => {
					// 清理失败不能丢弃已交付的唯一会话句柄。
					console.warn("Session creation reservation retained");
				});
		}
	}
	const backend: RuntimeHostSessionBackend = {
		async createAssembly(request) {
			if (request.cwd !== cwd || (request.sessionDir !== undefined && request.sessionDir !== directory))
				throw new Error("Session binding mismatch");
			if (request.sessionPath === undefined) {
				const id = request.sessionId;
				requireSessionId(id);
				return admit(id, () => options.durable.createAssembly({ ...request, sessionDir: directory }));
			}
			const route = (await scanPath(request.sessionPath)).owner(request.sessionPath);
			if (
				route.row.id !== request.sessionId ||
				(route.row.agentId && request.agent && route.row.agentId !== request.agent.id)
			)
				throw new Error("Session identity mismatch");
			const { familyPath } = route.row;
			if (reopening.has(familyPath)) throw new Error("Session family reopening");
			reopening.add(familyPath);
			group.version++;
			try {
				return await options.durable.createAssembly({ ...request, sessionDir: directory });
			} finally {
				reopening.delete(familyPath);
				group.version++;
			}
		},
	};
	async function readVerified<T>(path: string, read: (route: Owner) => Promise<T>) {
		const snapshot = await inspectPath(path);
		const route = snapshot.owner(path, true);
		if (!route.available()) throw new Error("Worker binding unavailable");
		const result = await read(route);
		// 离线读取期间可能经历整次重开；不能仅凭同名路径和有效租约交付旧快照。
		if (snapshot.owner(path, true) !== route || !route.available()) throw new Error("Worker binding unavailable");
		return result;
	}
	async function readHistory(path: string, { tail }: { tail?: number } = {}) {
		if (tail !== undefined) checkHistoryTail(tail);
		return readVerified(path, async (route) => {
			const history = route.online ? await route.online(tail) : await options.readDurable(route.row, tail);
			return tail ? history.slice(-tail) : history;
		});
	}
	async function readHistoryPage(path: string, { limit, before }: { limit: number; before?: string }) {
		checkHistoryTail(limit);
		return readVerified(path, (route) => {
			if (!route.readWindow || (route.online && !route.historyLease)) throw new Error("History page unavailable");
			return page(route.row, group.version, route.historyLease, limit, before, route.readWindow);
		});
	}
	async function resolveDurable(path: string, { readOnly = false }: { readOnly?: boolean } = {}) {
		const { lookup, requireComplete } = await scanPath(path, readOnly);
		if (!readOnly) requireComplete();
		const route = lookup(path);
		if (route && route.row.path !== path) throw new Error("Aliased session path");
		if (!route) return undefined;
		if (!route.available()) {
			if (!readOnly) throw new Error("Worker binding unavailable");
			return ownershipRow(route.row);
		}
		return { ...route.row };
	}
	return {
		catalog,
		backend,
		access,
		inspectAccess,
		readHistory,
		readHistoryPage,
		resolveDurable,
		isOwnershipComplete: async () => (await inspect()).complete(),
	};
}
