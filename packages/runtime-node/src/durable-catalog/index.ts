import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, realpath, rmdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type {
	HistoryEntry,
	RuntimeHostSessionBackend,
	RuntimeSessionAccessResolver,
	RuntimeSessionCatalog,
	SessionHistoryInfo,
} from "@tengen/runtime-core";
import { projectConversationDocumentHistory } from "@tengen/runtime-core/conversation";
import {
	FileConversationRuntimeSessionCatalog,
	FileConversationRuntimeSessionFileHistoryReader,
} from "../conversation/file-conversation-session-services.js";
import { readLegacySessionDocument } from "../conversation/legacy-session-document-reader.js";

export interface DurableCatalogRow extends SessionHistoryInfo {
	familyId: string;
	familyPath: string;
}
export interface MixedDirectoryOptions {
	directory: string;
	cwd: string;
	newSessions: "kernel" | "durable";
	kernel: RuntimeHostSessionBackend;
	durable: RuntimeHostSessionBackend;
	/** 由已绑定的存储端读取；活动族必须由持有租约的 Worker 提供，不能打开第二个连接。 */
	listDurable(
		directory: string,
		options: { activeFamilyPaths: string[]; ownershipOnly: boolean },
	): Promise<readonly DurableCatalogRow[]>;
	isDurableFamilyReserved(directory: string, sessionId: string): Promise<boolean>;
	readDurable(row: DurableCatalogRow): Promise<readonly HistoryEntry[]>;
	activeFamilies?(): readonly { rows: readonly DurableCatalogRow[]; read(id: string): readonly HistoryEntry[] }[];
}

type Owner =
	| { kind: "kernel" | "legacy"; row: SessionHistoryInfo }
	| { kind: "durable"; row: DurableCatalogRow; online?: () => readonly HistoryEntry[] };
const canonical = (path: string) => (process.platform === "win32" ? path.toLowerCase() : path);

/** 一个受管项目目录。索引由原格式重建；不把默认后端作为历史格式探测器。 */
export function createMixedSessionDirectory(options: MixedDirectoryOptions) {
	const { cwd, newSessions } = options;
	const directory = resolve(options.directory);
	const native = new FileConversationRuntimeSessionCatalog({ roots: [{ cwd, sessionDir: directory }] });
	const reader = new FileConversationRuntimeSessionFileHistoryReader({ cacheEntries: 0 });
	async function scan(ownershipOnly = true) {
		if ((await realpath(directory)) !== directory) throw new Error("Aliased session directory");
		const rows = new Map<string, Owner>();
		const ids = new Set<string>();
		function add(owner: Owner) {
			const { id, path } = owner.row;
			const key = canonical(path);
			if (!id || !id.trim() || resolve(path) !== path || owner.row.cwd !== cwd || ids.has(id) || rows.has(key))
				throw new Error("Conflicting session ownership");
			if (
				owner.kind === "durable" &&
				(dirname(dirname(owner.row.familyPath)) !== directory ||
					(path !== owner.row.familyPath && dirname(path) !== directory) ||
					/\.jsonl$/i.test(path))
			)
				throw new Error("Untrusted Durable family");
			ids.add(id);
			rows.set(key, owner);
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
				const doc = await readLegacySessionDocument(path);
				const { sessionId: id, createdAt, cwd: source } = doc.identity;
				add({
					kind: "legacy",
					row: {
						id,
						path,
						cwd: source ?? cwd,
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
				add({ kind: "durable", row, online: () => family.read(row.id) });
			}
		}
		for (const row of await options.listDurable(directory, { activeFamilyPaths, ownershipOnly }))
			add({ kind: "durable", row });
		return { rows, ids };
	}
	async function owner(path: string) {
		if (!path || resolve(path) !== path) throw new Error("Invalid session path");
		const found = (await scan()).rows.get(canonical(path));
		if (found?.row.path !== path) throw new Error("Unowned session path");
		return found;
	}
	const catalog: RuntimeSessionCatalog = {
		async ownsSession(path) {
			return (await scan()).rows.get(canonical(path))?.row.path === path;
		},
		async listProjects() {
			const count = (await scan()).ids.size;
			return count ? [{ cwd, sessionCount: count }] : [];
		},
		async listSessions(project, dir) {
			if (project !== cwd || (dir !== undefined && dir !== directory))
				throw new Error("Untrusted session directory");
			return [...(await scan(false)).rows.values()]
				.map(({ row }) => ({ ...row }))
				.sort((a, b) => b.modifiedAt - a.modifiedAt || a.id.localeCompare(b.id));
		},
		async renameSession(path, name) {
			if ((await owner(path)).kind !== "kernel") throw new Error("Offline rename unavailable");
			await native.renameSession(path, name);
		},
		async deleteSessionArtifacts(path) {
			if ((await owner(path)).kind !== "kernel") throw new Error("Family deletion unavailable");
			await native.deleteSessionArtifacts(path);
		},
	};
	const access: RuntimeSessionAccessResolver = {
		async resolve(path) {
			const { kind } = await owner(path);
			return { readHistory: true, resume: kind !== "legacy", rename: kind === "kernel", delete: kind === "kernel" };
		},
	};
	const backend: RuntimeHostSessionBackend = {
		async createAssembly(request) {
			if (request.cwd !== cwd || (request.sessionDir !== undefined && request.sessionDir !== directory))
				throw new Error("Session binding mismatch");
			if (request.sessionPath === undefined) {
				if (!request.sessionId?.trim() || (await realpath(directory)) !== directory)
					throw new Error("Invalid session root or ID");
				// 在 RPC 前按公开身份原子预留。父进程死亡不能证明 Worker 未开始发布，
				// 因此只在确定没有派发、或已取得成功回执时解除预留。它不指示存储归属。
				const key = createHash("sha256").update(JSON.stringify(request.sessionId)).digest("hex");
				const path = join(directory, `.session-admission-${key}`);
				await mkdir(path, { mode: 0o700 });
				let uncertain = false;
				try {
					if (
						(await scan()).ids.has(request.sessionId) ||
						(await options.isDurableFamilyReserved(directory, request.sessionId))
					)
						throw new Error("Session identity unavailable");
					uncertain = true;
					const session = await options[newSessions].createAssembly(request);
					uncertain = false;
					return session;
				} finally {
					if (!uncertain)
						await rmdir(path).catch(() => {
							// 创建回执可能已交付，不能因清理失败丢弃唯一可关闭的会话句柄。
							console.warn("Session creation reservation retained");
						});
				}
			}
			const route = await owner(request.sessionPath);
			if (
				route.kind === "legacy" ||
				route.row.id !== request.sessionId ||
				(route.row.agentId && request.agent && route.row.agentId !== request.agent.id)
			)
				throw new Error("Session identity mismatch");
			return options[route.kind].createAssembly(request);
		},
	};
	async function readHistory(path: string) {
		const route = await owner(path);
		if (route.kind === "durable") return route.online ? route.online() : options.readDurable(route.row);
		if (route.kind === "kernel") return reader.read(path).history;
		const doc = await readLegacySessionDocument(path);
		if (doc.identity.sessionId !== route.row.id) throw new Error("Changed legacy session");
		return projectConversationDocumentHistory(doc);
	}
	return { catalog, backend, access, readHistory };
}
