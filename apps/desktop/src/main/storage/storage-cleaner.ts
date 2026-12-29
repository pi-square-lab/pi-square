import { randomUUID } from "node:crypto";
import { appendFile, lstat, mkdir, readdir, rename, rm } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import {
	STORAGE_IDLE_DAYS,
	type StorageBlockReason,
	type StorageCandidate,
	type StorageCleanFailure,
	type StorageCleanItemResult,
	type StorageCleanResult,
} from "../../shared/storage.js";
import { hasProtectedSessionStorage } from "../conversations/session-directory-protection.js";
import type { ProcessUsage } from "./process-usage.js";
import {
	APP_CACHE_DIRS,
	BUILD_MANIFESTS,
	DEPENDENCY_LOCKFILES,
	hasSensitiveName,
	STORAGE_STAGING_DIR,
} from "./storage-rules.js";

const CLEANUP_LOG = "storage-cleanup-log.jsonl";
const DAY_MS = 24 * 60 * 60 * 1000;
const INSTALL_COMMAND =
	/(\bnpm(-cli\.js)?|\bpnpm(\.c?js)?|\byarn(\.js)?|\bpip[\d.]*|-m pip)["']?\s+(install|ci|i|add|update|upgrade|download|wheel)\b/i;

/** 清理时刻的占用情况；扫描时的结论可能已经过时，每次清理前重新取。 */
export interface StorageUsageSnapshot {
	hasRunningSession: boolean;
	unknownSessionRoot: boolean;
	runningCwds: string[];
	/** null 表示读不到进程信息。 */
	processes: ProcessUsage | null;
}

export type StorageCleanOrigin = "settings" | "agent";

export interface StorageCleanerDependencies {
	home: string;
	verifyHome(): void;
	clearAppCache(): Promise<void>;
	currentUsage(): StorageUsageSnapshot;
	trash(path: string): Promise<void>;
	now(): number;
	/** 对话目录当前的最后写入时间，用来发现扫描之后又用过的对话。 */
	sessionUpdatedAt(cwd: string): number | null;
	onError(path: string, error: unknown): void;
}

function isWithin(path: string, root: string): boolean {
	if (process.platform === "win32") {
		path = path.replaceAll("/", sep).toLowerCase();
		root = root.replaceAll("/", sep).toLowerCase();
	}
	return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

export function findBlockReason(
	candidate: Pick<StorageCandidate, "kind" | "owner" | "path" | "evidence">,
	homes: readonly string[],
	usage: StorageUsageSnapshot,
): StorageBlockReason | undefined {
	// 清理 Chromium 缓存可能打断会话中的浏览器请求，模型传输本身由 Node 管理。
	if (candidate.kind === "app-cache") return usage.hasRunningSession ? "running-session" : undefined;
	const owners = candidate.owner ? homes.map((home) => join(home, candidate.owner ?? "")) : [];
	if (owners.some((owner) => usage.runningCwds.some((cwd) => isWithin(cwd, owner) || isWithin(owner, cwd)))) {
		return "running-session";
	}
	if ((candidate.owner && usage.unknownSessionRoot) || !usage.processes) return "usage-unknown";
	const { commands, cwds } = usage.processes;
	if (candidate.kind === "npm-cache" || candidate.kind === "pip-cache") {
		return commands.some((command) => INSTALL_COMMAND.test(command)) ? "install-running" : undefined;
	}
	const roots = [...owners, ...homes.map((home) => join(home, candidate.path))];
	if (cwds.some((cwd) => roots.some((root) => isWithin(cwd, root)))) return "in-use";
	if (commands.some((command) => roots.some((root) => command.includes(root)))) return "in-use";
	if (candidate.kind === "npx-package") {
		// npx 启动的服务可能改写自己的进程标题，路径就看不到了；它的父进程仍带着包名。
		const names = candidate.evidence.flatMap((fact) => (fact.startsWith("package: ") ? [fact.slice(9)] : []));
		if (
			commands.some((command) => /\bnpx\b|npm exec/.test(command) && names.some((name) => command.includes(name)))
		) {
			return "in-use";
		}
	}
	return undefined;
}

export async function cleanStorage(
	ids: readonly string[],
	candidates: readonly StorageCandidate[],
	origin: StorageCleanOrigin,
	deps: StorageCleanerDependencies,
): Promise<StorageCleanResult> {
	deps.verifyHome();
	const realHome = deps.home;
	const homes = [realHome];
	const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]));
	const items: StorageCleanItemResult[] = [];
	let appCacheCleared = false;

	for (const id of new Set(ids)) {
		const candidate = byId.get(id);
		if (!candidate) {
			items.push({ id, path: "", bytes: 0, disposal: "delete", ok: false, reason: "not-found" });
			continue;
		}
		const base = { id, path: candidate.path, bytes: candidate.bytes, disposal: candidate.disposal };
		const refusal = await refuse(candidate, realHome, homes, deps.currentUsage(), origin, deps);
		if (refusal) {
			items.push({ ...base, ok: false, reason: refusal });
			continue;
		}
		const target = join(realHome, candidate.path);
		try {
			const staged =
				candidate.kind !== "app-cache" && candidate.disposal === "delete"
					? join(realHome, STORAGE_STAGING_DIR, randomUUID())
					: undefined;
			deps.verifyHome();
			if (staged) {
				await mkdir(dirname(staged), { recursive: true });
				if (!(await isRealDirectory(realHome, STORAGE_STAGING_DIR)))
					throw new Error("Invalid pi-square cleanup staging");
			}
			// 前一项的回收或本项的目录检查期间，新的写者可能已经占槽。
			const blocked = findBlockReason(candidate, homes, deps.currentUsage());
			if (blocked) {
				items.push({ ...base, ok: false, reason: blocked });
				continue;
			}
			deps.verifyHome();
			if (candidate.kind === "app-cache") {
				// 这两个目录正被 Chromium 打开着，只能请它自己清。
				if (!appCacheCleared) await deps.clearAppCache();
				appCacheCleared = true;
			} else if (staged) {
				await rename(target, staged);
				await rm(staged, { recursive: true, force: true, maxRetries: 3 }).catch((error: unknown) =>
					deps.onError(staged, error),
				);
			} else await deps.trash(target);
			items.push({ ...base, ok: true });
			await appendLog(
				deps,
				`${JSON.stringify({
					at: new Date(deps.now()).toISOString(),
					origin,
					path: candidate.path,
					bytes: candidate.bytes,
					disposal: candidate.disposal,
					restoreCommand: candidate.restoreCommand,
				})}\n`,
			).catch((error: unknown) => deps.onError(CLEANUP_LOG, error));
		} catch (error) {
			deps.onError(candidate.path, error);
			items.push({ ...base, ok: false, reason: "failed" });
		}
	}

	const sum = (disposal: StorageCandidate["disposal"]) =>
		items.reduce((total, item) => total + (item.ok && item.disposal === disposal ? item.bytes : 0), 0);
	return { freedBytes: sum("delete"), trashedBytes: sum("trash"), items };
}

/** 把整个对话目录或项目移到废纸篓；只接受扫描列出的路径，删除前同样核对占用与符号链接。 */
export async function trashStorageOwner(
	owner: { path: string; bytes: number },
	deps: Pick<StorageCleanerDependencies, "home" | "trash" | "now" | "onError" | "currentUsage" | "verifyHome">,
): Promise<StorageCleanFailure | null> {
	deps.verifyHome();
	const realHome = deps.home;
	const homes = [realHome];
	const subject = { kind: "build-output" as const, owner: owner.path, path: owner.path, evidence: [] };
	const blocked = findBlockReason(subject, homes, deps.currentUsage());
	if (blocked) return blocked;
	const target = join(realHome, owner.path);
	if (!(await isRealDirectory(realHome, owner.path))) return "changed";
	try {
		if (await hasProtectedSessionStorage(target, "artifacts")) return "not-allowed";
		const latest = findBlockReason(subject, homes, deps.currentUsage());
		if (latest) return latest;
		deps.verifyHome();
		await deps.trash(target);
	} catch (error) {
		deps.onError(owner.path, error);
		return "failed";
	}
	const entry = { at: new Date(deps.now()).toISOString(), origin: "settings", ...owner, disposal: "trash" };
	await appendLog(deps, `${JSON.stringify(entry)}\n`).catch((error: unknown) => deps.onError(CLEANUP_LOG, error));
	return null;
}

/** 必须先核实父目录，直接 lstat 子项或 realpath 会穿过已经换成链接的祖先。 */
async function isRealDirectory(home: string, path: string): Promise<boolean> {
	try {
		let current = home;
		for (const part of path.split("/")) {
			if (!part || part === "." || part === ".." || part.includes("\\")) return false;
			current = join(current, part);
			if (!(await lstat(current)).isDirectory()) return false;
		}
		return true;
	} catch {
		return false;
	}
}

async function appendLog(deps: Pick<StorageCleanerDependencies, "home" | "verifyHome">, entry: string) {
	deps.verifyHome();
	const path = join(deps.home, CLEANUP_LOG);
	const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
	});
	if (info && (!info.isFile() || info.nlink !== 1)) throw new Error("Invalid pi-square cleanup log");
	await appendFile(path, entry, { flag: info ? "a" : "ax", mode: 0o600 });
}

/** 仅回收本产品专属暂存目录的单个清理槽，不能递归删除未知目录或受管存储。 */
export async function purgeStagedStorage(home: string, verifyHome: () => void): Promise<void> {
	const staging = join(home, STORAGE_STAGING_DIR);
	if (!(await isRealDirectory(home, STORAGE_STAGING_DIR))) return;
	for (const entry of await readdir(staging, { withFileTypes: true })) {
		if (!entry.isDirectory() || !/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/.test(entry.name))
			continue;
		const path = join(staging, entry.name);
		if (await hasProtectedSessionStorage(path, "artifacts")) continue;
		verifyHome();
		await rm(path, { recursive: true, force: true });
	}
}

async function refuse(
	candidate: StorageCandidate,
	realHome: string,
	homes: readonly string[],
	usage: StorageUsageSnapshot,
	origin: StorageCleanOrigin,
	deps: StorageCleanerDependencies,
): Promise<StorageCleanFailure | undefined> {
	if (origin === "settings" && candidate.tier !== "manual") return "not-allowed";
	const blocked = findBlockReason(candidate, homes, usage);
	if (blocked) return blocked;
	if (origin === "settings" && candidate.owner) {
		const updatedAt = deps.sessionUpdatedAt(join(deps.home, candidate.owner));
		if (updatedAt === null || deps.now() - updatedAt < STORAGE_IDLE_DAYS * DAY_MS) return "changed";
	}
	return (await isUnchanged(candidate, realHome)) ? undefined : "changed";
}

/** 扫描之后目录可能被换成符号链接、清单可能没了、产物里可能多了数据库：删除前按原规则重新核对。 */
async function isUnchanged(candidate: StorageCandidate, realHome: string): Promise<boolean> {
	const target = join(realHome, candidate.path);
	const parent = dirname(target);
	try {
		if (!(await isRealDirectory(realHome, candidate.path))) return false;
		if (candidate.kind === "app-cache") {
			for (const name of APP_CACHE_DIRS) {
				if (await hasProtectedSessionStorage(join(parent, name), "artifacts")) return false;
			}
			return true;
		}
		if (await hasProtectedSessionStorage(target, "artifacts")) return false;
		if (candidate.kind === "python-venv") return (await lstat(join(target, "pyvenv.cfg"))).isFile();
		if (candidate.kind !== "dependencies" && candidate.kind !== "build-output") return true;
		const siblings = new Set(await readdir(parent));
		if (candidate.kind === "build-output") {
			return BUILD_MANIFESTS.some((file) => siblings.has(file)) && !(await containsSensitive(target));
		}
		return (
			candidate.disposal === "trash" ||
			(siblings.has("package.json") && DEPENDENCY_LOCKFILES.some(([file]) => siblings.has(file)))
		);
	} catch {
		return false;
	}
}

async function containsSensitive(path: string): Promise<boolean> {
	for (const entry of await readdir(path, { withFileTypes: true })) {
		if (hasSensitiveName(entry.name)) return true;
		if (entry.isDirectory() && (await containsSensitive(join(path, entry.name)))) return true;
	}
	return false;
}
