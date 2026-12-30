import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { TurnFileSnapshotStore } from "@pi-square/coding-agent/composition";
import type {
	TurnReviewComment,
	TurnReviewFeedback,
	TurnReviewSessionState,
	TurnReviewTurnState,
} from "../../shared/turn-changes.js";
import { inspectSessionPath } from "../conversations/session-directory-protection.js";

const BLOB_ID_RE = /^[0-9a-f]{64}$/;
const DEFAULT_MAX_SESSION_BYTES = 100 * 1024 * 1024; // 100 MiB per session
const REVIEW_STATE_VERSION = 1;

interface PersistedReviewState {
	readonly version: 1;
	readonly turns: Record<string, TurnReviewTurnState>;
}

export interface NodeTurnSnapshotStoreOptions {
	readonly rootDir: string;
	readonly maxSessionBytes?: number;
}

function normalizeSessionKey(sessionKey: string): string {
	const trimmed = sessionKey.trim();
	return process.platform === "win32" ? trimmed.toLowerCase().replaceAll("\\", "/") : trimmed;
}

function sessionDirName(sessionKey: string): string {
	return createHash("sha256").update(normalizeSessionKey(sessionKey)).digest("hex").slice(0, 32);
}

function sha256Hex(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function emptyFeedback(): TurnReviewFeedback {
	return { comments: [], note: "" };
}

function emptyTurnState(): TurnReviewTurnState {
	return { revertedPaths: [], feedback: emptyFeedback() };
}

function sanitizeComments(raw: unknown): TurnReviewComment[] {
	if (!Array.isArray(raw)) return [];
	const out: TurnReviewComment[] = [];
	for (const entry of raw) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
		const c = entry as Record<string, unknown>;
		if (
			typeof c.id !== "string" ||
			typeof c.path !== "string" ||
			(c.side !== "additions" && c.side !== "deletions") ||
			typeof c.start !== "number" ||
			typeof c.end !== "number" ||
			typeof c.body !== "string"
		) {
			continue;
		}
		const excerpt = Array.isArray(c.excerpt)
			? c.excerpt.filter((line): line is string => typeof line === "string")
			: [];
		out.push({
			id: c.id,
			path: c.path,
			side: c.side,
			start: c.start,
			end: c.end,
			body: c.body,
			excerpt,
		});
	}
	return out;
}

function sanitizeReviewState(raw: unknown): Record<string, TurnReviewTurnState> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const candidate = raw as { version?: unknown; turns?: unknown };
	if (candidate.version !== REVIEW_STATE_VERSION || !candidate.turns || typeof candidate.turns !== "object") {
		return {};
	}
	const out: Record<string, TurnReviewTurnState> = {};
	for (const [turnId, value] of Object.entries(candidate.turns as Record<string, unknown>)) {
		if (!turnId || !value || typeof value !== "object" || Array.isArray(value)) continue;
		const entry = value as { revertedPaths?: unknown; feedback?: unknown };
		const revertedPaths = Array.isArray(entry.revertedPaths)
			? [...new Set(entry.revertedPaths.filter((p): p is string => typeof p === "string" && p.length > 0))]
			: [];
		const fbRaw =
			entry.feedback && typeof entry.feedback === "object" && !Array.isArray(entry.feedback)
				? (entry.feedback as { comments?: unknown; note?: unknown })
				: undefined;
		const feedback: TurnReviewFeedback = {
			comments: sanitizeComments(fbRaw?.comments),
			note: typeof fbRaw?.note === "string" ? fbRaw.note : "",
		};
		if (revertedPaths.length > 0 || feedback.comments.length > 0 || feedback.note.length > 0) {
			out[turnId] = { revertedPaths, feedback };
		}
	}
	return out;
}

async function atomicWriteFile(filePath: string, data: Uint8Array | string): Promise<void> {
	const tmp = `${filePath}.${randomUUID()}.tmp`;
	await writeFile(tmp, data);
	await rename(tmp, filePath);
}

/**
 * Session-private, content-addressed blob storage and sidecar review state
 * (`revertedPaths` + unsent review comments/notes) stored under
 * `~/.pi-square/desktop-app/turn-snapshots/<sessionHash>/`.
 */
export class NodeTurnSnapshotStore implements TurnFileSnapshotStore {
	readonly #rootDir: string;
	readonly #maxSessionBytes: number;
	readonly #stateLocks = new Map<string, Promise<void>>();

	constructor(options: NodeTurnSnapshotStoreOptions) {
		this.#rootDir = resolve(options.rootDir);
		this.#maxSessionBytes = options.maxSessionBytes ?? DEFAULT_MAX_SESSION_BYTES;
	}

	#sessionDir(sessionKey: string): string {
		return join(this.#rootDir, sessionDirName(sessionKey));
	}

	#blobsDir(sessionKey: string): string {
		return join(this.#sessionDir(sessionKey), "blobs");
	}

	#reviewStatePath(sessionKey: string): string {
		return join(this.#sessionDir(sessionKey), "review-state.json");
	}

	async putBlob(sessionKey: string, bytes: Uint8Array): Promise<string> {
		const blobId = sha256Hex(bytes);
		const blobsDir = this.#blobsDir(sessionKey);
		await mkdir(blobsDir, { recursive: true });
		const blobPath = join(blobsDir, blobId);
		try {
			await access(blobPath);
		} catch {
			await atomicWriteFile(blobPath, bytes);
		}
		void this.#enforceQuota(sessionKey).catch(() => {});
		return blobId;
	}

	async getBlob(sessionKey: string, blobId: string): Promise<Uint8Array | null> {
		if (!BLOB_ID_RE.test(blobId)) return null;
		try {
			const file = join(this.#blobsDir(sessionKey), blobId);
			if (typeof (await inspectSessionPath(file, "file")) === "string") return null;
			const bytes = await readFile(file);
			// 强制覆盖只跳过工作区冲突检查，不得信任已损坏的快照。
			return sha256Hex(bytes) === blobId ? bytes : null;
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
			throw error;
		}
	}

	async readSessionState(sessionKey: string): Promise<TurnReviewSessionState> {
		try {
			const raw = await readFile(this.#reviewStatePath(sessionKey), "utf-8");
			return { turns: sanitizeReviewState(JSON.parse(raw)) };
		} catch {
			return { turns: {} };
		}
	}

	async updateTurnState(
		sessionKey: string,
		turnId: string,
		updater: (current: TurnReviewTurnState) => TurnReviewTurnState,
	): Promise<TurnReviewTurnState> {
		return this.#withStateLock(sessionKey, async () => {
			const currentSession = await this.readSessionState(sessionKey);
			const nextTurns: Record<string, TurnReviewTurnState> = { ...currentSession.turns };
			const existing = nextTurns[turnId] ?? emptyTurnState();
			const updated = updater(existing);
			const normalized: TurnReviewTurnState = {
				revertedPaths: [...new Set(updated.revertedPaths)],
				feedback: {
					comments: [...updated.feedback.comments],
					note: updated.feedback.note,
				},
			};
			if (
				normalized.revertedPaths.length === 0 &&
				normalized.feedback.comments.length === 0 &&
				normalized.feedback.note.length === 0
			) {
				delete nextTurns[turnId];
			} else {
				nextTurns[turnId] = normalized;
			}
			await mkdir(this.#sessionDir(sessionKey), { recursive: true });
			const payload: PersistedReviewState = { version: REVIEW_STATE_VERSION, turns: nextTurns };
			await atomicWriteFile(this.#reviewStatePath(sessionKey), JSON.stringify(payload, null, 2));
			return normalized;
		});
	}

	async deleteSessionSnapshots(sessionKey: string): Promise<void> {
		await rm(this.#sessionDir(sessionKey), { recursive: true, force: true });
	}

	async #enforceQuota(sessionKey: string): Promise<void> {
		const blobsDir = this.#blobsDir(sessionKey);
		let names: string[];
		try {
			names = await readdir(blobsDir);
		} catch {
			return;
		}
		const stats: Array<{ path: string; size: number; mtimeMs: number }> = [];
		let total = 0;
		for (const name of names) {
			if (!BLOB_ID_RE.test(name)) continue;
			const full = join(blobsDir, name);
			try {
				const info = await stat(full);
				total += info.size;
				stats.push({ path: full, size: info.size, mtimeMs: info.mtimeMs });
			} catch {
				// Ignore racing deletions.
			}
		}
		if (total <= this.#maxSessionBytes) return;
		stats.sort((left, right) => left.mtimeMs - right.mtimeMs);
		for (const entry of stats) {
			if (total <= this.#maxSessionBytes) break;
			await rm(entry.path, { force: true }).catch(() => {});
			total -= entry.size;
		}
	}

	#withStateLock<T>(sessionKey: string, task: () => Promise<T>): Promise<T> {
		const key = sessionDirName(sessionKey);
		const prev = this.#stateLocks.get(key) ?? Promise.resolve();
		const next = prev.then(task, task);
		const settled = next.then(
			() => undefined,
			() => undefined,
		);
		this.#stateLocks.set(key, settled);
		void settled.finally(() => {
			if (this.#stateLocks.get(key) === settled) this.#stateLocks.delete(key);
		});
		return next;
	}
}
