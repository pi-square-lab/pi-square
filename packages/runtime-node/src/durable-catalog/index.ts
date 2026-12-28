import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, realpath, rmdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fromPortableTengenPath } from "@tengen/action-rpc";
import type {
	HistoryEntry,
	RuntimeHostSessionBackend,
	RuntimeSessionAccessResolver,
	RuntimeSessionCatalog,
	RuntimeSessionCreateRequest,
	SessionHistoryInfo,
} from "@tengen/runtime-core";
import { projectConversationDocumentHistory } from "@tengen/runtime-core/conversation";
import {
	FileConversationRuntimeSessionCatalog,
	FileConversationRuntimeSessionFileHistoryReader,
} from "../conversation/file-conversation-session-services.js";
import {
	readLegacySessionDocument,
	readLegacySessionDocumentSource,
} from "../conversation/legacy-session-document-reader.js";
import { LegacySessionImportError } from "../conversation/legacy-session-import-analyzer.js";
import {
	type LegacySessionMigrationOptions,
	migrateLegacySessionToV2,
} from "../conversation/legacy-session-migration.js";
import { observeDurable } from "../durable-diagnostics.js";
import { checkHistoryTail } from "./history-tail.js";
import { ownershipRow } from "./ownership.js";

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
type Destination = "kernel" | "durable";
export interface MixedDirectoryOptions {
	directory: string;
	cwd: string;
	newSessions: Destination | ((sessionId: string) => Destination);
	onUnavailable?(problem: FamilyProblem): void;
	kernel: RuntimeHostSessionBackend;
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
	}[];
}

type Owner =
	| { kind: "kernel"; row: SessionHistoryInfo }
	| { kind: "legacy"; row: SessionHistoryInfo; supportedVersion: boolean }
	| {
			kind: "durable";
			row: DurableCatalogRow;
			online?: (tail?: number) => readonly HistoryEntry[] | Promise<readonly HistoryEntry[]>;
			available(): boolean;
	  };

function unavailable(route: Owner) {
	return route.kind === "durable" && !route.available();
}

function catalogRow(route: Owner) {
	return route.kind === "durable" && !route.available() ? ownershipRow(route.row) : { ...route.row };
}
const canonical = (path: string) => (process.platform === "win32" ? path.toLowerCase() : path);

// 同一进程组可有多个目录实例。只登记本次重开的物理族根，不缓存旧行或写权限。
type Group = { reopening: Set<string>; version: number };
const groups = new WeakMap<NonNullable<MixedDirectoryOptions["activeFamilies"]>, Group>();

/** 一个受管项目目录。索引由原格式重建；不把默认后端作为历史格式探测器。 */
export function createMixedSessionDirectory(options: MixedDirectoryOptions) {
	const { cwd, newSessions } = options;
	const directory = resolve(options.directory);
	const { activeFamilies, canAccessDurable } = options;
	const permitted = (id: string) => !canAccessDurable || canAccessDurable(id) === true;
	const group = (activeFamilies && groups.get(activeFamilies)) ?? { reopening: new Set<string>(), version: 0 };
	if (activeFamilies) groups.set(activeFamilies, group);
	const { reopening } = group;
	const native = new FileConversationRuntimeSessionCatalog({ roots: [{ cwd, sessionDir: directory }] });
	const reader = new FileConversationRuntimeSessionFileHistoryReader({ cacheEntries: 0 });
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
			native: 0,
			legacyV1: 0,
			legacyV2: 0,
			legacyV3: 0,
			legacyOther: 0,
			durableRoots: 0,
			durableBranches: 0,
		};
		function add(owner: Owner) {
			const { id, path } = owner.row;
			const key = canonical(path);
			if (!id || id.trim() !== id || resolve(path) !== path || owner.row.cwd !== cwd || ids.has(id) || rows.has(key))
				throw new Error("Conflicting session ownership");
			if (
				owner.kind === "durable" &&
				(dirname(dirname(owner.row.familyPath)) !== directory ||
					(path !== owner.row.familyPath && dirname(path) !== directory) ||
					/\.jsonl$/i.test(path))
			)
				throw new Error("Untrusted Durable family");
			ids.set(id, owner);
			rows.set(key, owner);
			if (owner.kind === "kernel") inventory.native++;
			else if (owner.kind === "durable") {
				if (id === owner.row.familyId) inventory.durableRoots++;
				else inventory.durableBranches++;
			}
		}
		const files = await readdir(directory, { withFileTypes: true });
		const nativeRows = await native.listSessions(cwd, directory);
		const byPath = new Map(nativeRows.map((row) => [row.path, row]));
		for (const file of files) {
			if (!/\.jsonl$/i.test(file.name)) continue;
			const path = join(directory, file.name);
			const stats = await lstat(path);
			if (!file.isFile() || !stats.isFile() || stats.nlink !== 1 || (await realpath(path)) !== path)
				throw new Error("Invalid session file");
			if (/\.conversation\.jsonl$/i.test(file.name)) {
				const row = byPath.get(path);
				if (!row || !(await native.ownsSession(path))) throw new Error("Invalid native conversation");
				add({ kind: "kernel", row });
			} else {
				// 原版 JSONL 只能交给原解析器做展示，不能交给 v2 仓储改写。
				const { document: doc, formatVersion } = await readLegacySessionDocumentSource(path);
				const version =
					formatVersion === 1
						? "legacyV1"
						: formatVersion === 2
							? "legacyV2"
							: formatVersion === 3
								? "legacyV3"
								: "legacyOther";
				inventory[version]++;
				const { sessionId: id, createdAt, cwd: source } = doc.identity;
				add({
					kind: "legacy",
					supportedVersion: version !== "legacyOther",
					row: {
						id,
						path,
						cwd: source === undefined ? cwd : fromPortableTengenPath(source),
						name: doc.name,
						createdAt,
						modifiedAt: stats.mtimeMs,
						firstMessage: "",
					},
				});
			}
		}
		const activeFamilyPaths: string[] = [];
		for (const family of options.activeFamilies?.() ?? []) {
			const root = family.rows.find((row) => row.id === row.familyId && row.path === row.familyPath);
			if (!root) throw new Error("Missing Worker family root");
			activeFamilyPaths.push(root.path);
			for (const row of family.rows) {
				if (row.familyPath !== root.path || row.familyId !== root.id) throw new Error("Inconsistent Worker family");
				add({
					kind: "durable",
					row,
					online: (tail) =>
						tail !== undefined && family.preview ? family.preview(row.id, tail) : family.read(row.id, tail),
					available: () => permitted(row.id) && (!family.available || family.available()),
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
			add({ kind: "durable", row, available: () => row.bound !== false && permitted(row.id) });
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
			// 过期时仍可按精确路径读取原生行，但不能据旧视图探测 Durable 或证明路径不存在。
			if (((pending.length || stale()) && route?.row.path !== path) || (stale() && route?.kind === "durable"))
				throw new IncompleteSessionOwnershipError();
			return route;
		}
		function owner(path: string, readOnly = false) {
			if (!readOnly) requireComplete();
			const found = lookup(path);
			if (found?.row.path !== path) throw new Error("Unowned session path");
			if (!readOnly && unavailable(found)) throw new Error("Worker binding unavailable");
			return found;
		}
		function visibleRows() {
			const values = [...rows.values()];
			return stale() ? values.filter((route) => route.kind !== "durable") : values;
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
		async renameSession(path, name) {
			if ((await scanPath(path)).owner(path).kind !== "kernel") throw new Error("Offline rename unavailable");
			await native.renameSession(path, name);
		},
		async deleteSessionArtifacts(path) {
			if ((await scanPath(path)).owner(path).kind !== "kernel") throw new Error("Family deletion unavailable");
			await native.deleteSessionArtifacts(path);
		},
	};
	async function inspectPath(path: string) {
		const snapshot = await scanPath(path, true);
		const route = snapshot.owner(path, true);
		if (route.kind === "durable" && options.verifyDurableRead) await options.verifyDurableRead(path);
		// 宿主查权期间可能已完成整次重开，调用方必须在原快照上复核代次。
		return snapshot;
	}
	async function inspectAccess(path: string) {
		const snapshot = await inspectPath(path);
		const route = snapshot.owner(path, true);
		const readHistory = !unavailable(route);
		const writable = readHistory && snapshot.complete();
		const native = writable && route.kind === "kernel";
		return {
			access: { readHistory, resume: writable && route.kind !== "legacy", rename: native, delete: native },
			durable: route.kind === "durable" ? ownershipRow(route.row) : undefined,
			// 旧格式的写入由原宿主决定。这只是必要条件，不允许混合目录直接改写旧源。
			originalWritable: native || (writable && route.kind === "legacy" && route.supportedVersion),
		};
	}
	const access: RuntimeSessionAccessResolver = {
		resolve: async (path) => (await inspectAccess(path)).access,
	};
	function requireSessionId(id: string | undefined): asserts id is string {
		if (!id?.trim() || id.trim() !== id) throw new Error("Invalid session root or ID");
	}
	// 新建与旧格式导入必须争用同一公开身份。远端派发失败不代表写者没有发布；
	// 本地导入则等原子发布器完成后才返回，校验失败或目标冲突都可释放预留。
	async function admit<T>(
		id: string,
		sourcePath: string | undefined,
		publish: () => Promise<T>,
		validate?: () => void,
	) {
		if ((await realpath(directory)) !== directory) throw new Error("Invalid session root or ID");
		const key = createHash("sha256").update(JSON.stringify(id)).digest("hex");
		const path = join(directory, `.session-admission-${key}`);
		await mkdir(path, { mode: 0o700 });
		let uncertain = false;
		try {
			const { ids, owner, requireComplete } = await scan();
			requireComplete();
			const existing = ids.get(id);
			if (sourcePath !== undefined && owner(sourcePath).kind !== "legacy") throw new Error("Invalid legacy source");
			if (
				(existing && (sourcePath === undefined || existing.kind !== "kernel")) ||
				(await options.isDurableFamilyReserved(directory, id))
			)
				throw new Error("Session identity unavailable");
			requireComplete();
			validate?.();
			uncertain = sourcePath === undefined;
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
	async function migrateLegacy(input: LegacySessionMigrationOptions & { readonly targetSessionId: string }) {
		const migration = { ...input };
		requireSessionId(migration.targetSessionId);
		if (migration.targetRootDir !== directory || !migration.sourcePath) throw new Error("Session binding mismatch");
		try {
			const result = await admit(migration.targetSessionId, migration.sourcePath, () =>
				migrateLegacySessionToV2(migration),
			);
			observeDurable({ event: "legacy_import", result: result.created ? "created" : "reused" });
			return result;
		} catch (error) {
			// 只统计分析器明确拒绝的记录；占锁、目录不完整和目标冲突都不是格式不兼容。
			if (error instanceof LegacySessionImportError)
				observeDurable({ event: "legacy_import", result: "incompatible" });
			throw error;
		}
	}
	async function assembleKernel(request: RuntimeSessionCreateRequest) {
		const assembly = await options.kernel.createAssembly(request);
		observeDurable({ event: "kernel_assembled", mode: request.sessionPath === undefined ? "create" : "resume" });
		return assembly;
	}
	const backend: RuntimeHostSessionBackend = {
		async createAssembly(request) {
			if (request.cwd !== cwd || (request.sessionDir !== undefined && request.sessionDir !== directory))
				throw new Error("Session binding mismatch");
			if (request.sessionPath === undefined) {
				const id = request.sessionId;
				requireSessionId(id);
				const destination = typeof newSessions === "function" ? newSessions(id) : newSessions;
				return admit(
					id,
					undefined,
					() =>
						destination === "durable"
							? options.durable.createAssembly({ ...request, sessionDir: directory })
							: assembleKernel(request),
					() => {
						if (typeof newSessions === "function" && newSessions(id) !== destination)
							throw new Error("Session route changed");
						if (destination !== "kernel" && destination !== "durable")
							throw new Error("Unsupported session route");
						if (destination === "durable" && !permitted(id)) throw new Error("Worker binding unavailable");
					},
				);
			}
			const route = (await scanPath(request.sessionPath)).owner(request.sessionPath);
			if (
				route.kind === "legacy" ||
				route.row.id !== request.sessionId ||
				(route.row.agentId && request.agent && route.row.agentId !== request.agent.id)
			)
				throw new Error("Session identity mismatch");
			if (route.kind !== "durable") return assembleKernel(request);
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
	async function readHistory(path: string, { tail }: { tail?: number } = {}) {
		if (tail !== undefined) checkHistoryTail(tail);
		const snapshot = await inspectPath(path);
		const route = snapshot.owner(path, true);
		if (route.kind === "durable") {
			if (unavailable(route)) throw new Error("Worker binding unavailable");
			const history = route.online ? await route.online(tail) : await options.readDurable(route.row, tail);
			// 离线读取期间可能经历整次重开；不能仅凭同名路径和有效租约交付旧快照。
			if (snapshot.owner(path, true) !== route || unavailable(route)) throw new Error("Worker binding unavailable");
			return tail ? history.slice(-tail) : history;
		}
		if (tail !== undefined) throw new Error("Not a Durable preview");
		if (route.kind === "kernel") return reader.read(path).history;
		const doc = await readLegacySessionDocument(path);
		if (doc.identity.sessionId !== route.row.id) throw new Error("Changed legacy session");
		return projectConversationDocumentHistory(doc);
	}
	async function resolveDurable(path: string, { readOnly = false }: { readOnly?: boolean } = {}) {
		const { lookup, requireComplete } = await scanPath(path, readOnly);
		if (!readOnly) requireComplete();
		const route = lookup(path);
		if (route && route.row.path !== path) throw new Error("Aliased session path");
		if (route?.kind !== "durable") return undefined;
		if (unavailable(route)) {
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
		resolveDurable,
		migrateLegacy,
		isOwnershipComplete: async () => (await inspect()).complete(),
	};
}
