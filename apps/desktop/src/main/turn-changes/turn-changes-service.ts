import { createHash } from "node:crypto";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, posix, relative, resolve } from "node:path";
import type { TurnFileChangeItem, TurnFileChangesRecord } from "@pi-square/runtime-core";
import { parseProjectLocation, type SshConnection } from "@pi-square/ssh-transport";
import { createTwoFilesPatch } from "diff";
import type {
	TurnApplyFilesResult,
	TurnChangesApplyFilesRequest,
	TurnChangesGetDiffRequest,
	TurnChangesSaveFeedbackRequest,
	TurnChangesStateUpdatedEvent,
	TurnFileDiffResult,
	TurnReviewSessionState,
	TurnReviewTurnState,
} from "../../shared/turn-changes.js";
import { type SessionReview, withSessionReview } from "../conversations/managed-session-review.js";
import { inspectSessionPath, isSessionStorageEntry } from "../conversations/session-directory-protection.js";
import { mainT } from "../i18n/index.js";
import type { NodeTurnSnapshotStore } from "./turn-snapshot-store.js";

const textDecoder = new TextDecoder("utf-8", { fatal: false });

export interface TurnChangesServiceOptions {
	readonly snapshotStore: NodeTurnSnapshotStore;
	readonly resolveSshConnection?: (hostId: string) => SshConnection;
	readonly onStateUpdated?: (event: TurnChangesStateUpdatedEvent) => void;
}

interface TargetFilePort {
	tryReadFile(relativePath: string): Promise<Uint8Array | null>;
	writeFile(relativePath: string, bytes: Uint8Array): Promise<void>;
	deleteFile(relativePath: string): Promise<void>;
}

function sha256Hex(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function assertSafeRelativePath(relPath: string): string {
	const normalized = relPath.replaceAll("\\", "/");
	if (
		normalized.length === 0 ||
		normalized.startsWith("/") ||
		/^[a-zA-Z]:/.test(normalized) ||
		normalized.includes("\0")
	) {
		throw new Error(`Invalid workspace-relative path: ${relPath}`);
	}
	const parts = normalized.split("/");
	if (parts.some((part) => part === "" || part === "." || part === ".." || isSessionStorageEntry(part))) {
		throw new Error(`Path escapes workspace root: ${relPath}`);
	}
	return normalized;
}

function createLocalFilePort(cwd: string, check: () => void): TargetFilePort {
	const root = resolve(cwd);
	const resolveInside = async (relPath: string): Promise<string> => {
		const safe = assertSafeRelativePath(relPath);
		const full = resolve(root, safe);
		const rel = relative(root, full);
		if (
			rel.length === 0 ||
			rel.startsWith("..") ||
			isAbsolute(rel) ||
			(await inspectSessionPath(full, "file")) === "unsafe"
		) {
			throw new Error(`Path escapes workspace root: ${relPath}`);
		}
		check();
		return full;
	};
	return {
		async tryReadFile(relPath) {
			try {
				return await readFile(await resolveInside(relPath));
			} catch (error: unknown) {
				if (
					typeof error === "object" &&
					error !== null &&
					"code" in error &&
					(error as { code?: unknown }).code === "ENOENT"
				) {
					return null;
				}
				throw error;
			}
		},
		async writeFile(relPath, bytes) {
			const full = await resolveInside(relPath);
			await mkdir(dirname(full), { recursive: true });
			check();
			await writeFile(full, bytes);
		},
		async deleteFile(relPath) {
			try {
				await unlink(await resolveInside(relPath));
			} catch (error: unknown) {
				if (
					typeof error === "object" &&
					error !== null &&
					"code" in error &&
					(error as { code?: unknown }).code === "ENOENT"
				) {
					return;
				}
				throw error;
			}
		},
	};
}

function shellQuotePosix(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

function createSshFilePort(connection: SshConnection, remoteCwd: string, check: () => void): TargetFilePort {
	const normalizedRoot = posix.normalize(remoteCwd);
	const resolveRemote = async (relPath: string): Promise<string> => {
		const safe = assertSafeRelativePath(relPath);
		const target = posix.join(normalizedRoot, safe);
		const rel = posix.relative(normalizedRoot, target);
		if (rel.length === 0 || rel.startsWith("..") || posix.isAbsolute(rel)) {
			throw new Error(`Path escapes remote workspace root: ${relPath}`);
		}
		const expanded = await connection.expandRemotePath(target);
		check();
		return expanded;
	};
	return {
		async tryReadFile(relPath) {
			const target = await resolveRemote(relPath);
			const entry = await connection.stat(target);
			if (entry === null) return null;
			check();
			return connection.readFile(target);
		},
		async writeFile(relPath, bytes) {
			const target = await resolveRemote(relPath);
			await connection.makeDirectory(posix.dirname(target));
			check();
			await connection.writeFile(target, bytes);
		},
		async deleteFile(relPath) {
			const target = await resolveRemote(relPath);
			const result = await connection.exec(`rm -f -- ${shellQuotePosix(target)}`, { cwd: normalizedRoot });
			if (result.exitCode !== 0) {
				throw new Error(result.stderr.trim() || `Failed to delete remote file: ${relPath}`);
			}
		},
	};
}

// 按最新提交优先查找；请求中的 item、items 和 cwd 都不能充当历史或写入授权。
async function readTurnChanges(review: SessionReview, turnId: string): Promise<TurnFileChangesRecord | undefined> {
	for await (const page of review.pages()) {
		for (let i = page.length - 1; i >= 0; i--) {
			const entry = page[i];
			if (entry.type !== "turn_file_changes" || entry.changes.turnId !== turnId) continue;
			if (entry.changes.cwd !== review.row.cwd) throw new Error(mainT("runtime.managedProjectRejected"));
			return entry.changes;
		}
	}
}

/** Build a git-style unified diff string consumable by `@pierre/diffs` `PatchDiff`. */
export function buildUnifiedFilePatch(path: string, status: "A" | "M", beforeText: string, afterText: string): string {
	const raw = createTwoFilesPatch(`a/${path}`, `b/${path}`, beforeText, afterText, "", "", { context: 3 });
	const lines = raw.split("\n");
	// Strip the leading "===..." separator lines emitted by `diff.createTwoFilesPatch`.
	const headerIndex = lines.findIndex((line) => line.startsWith("--- "));
	const body = (headerIndex >= 0 ? lines.slice(headerIndex) : lines).join("\n");
	const prefix =
		status === "A" ? `diff --git a/${path} b/${path}\nnew file mode 100644\n` : `diff --git a/${path} b/${path}\n`;
	const normalizedBody = status === "A" ? body.replace(`--- a/${path}`, "--- /dev/null") : body;
	return `${prefix}${normalizedBody}`;
}

export class TurnChangesService {
	readonly #snapshotStore: NodeTurnSnapshotStore;
	readonly #resolveSshConnection?: (hostId: string) => SshConnection;
	readonly #onStateUpdated?: (event: TurnChangesStateUpdatedEvent) => void;

	constructor(options: TurnChangesServiceOptions) {
		this.#snapshotStore = options.snapshotStore;
		this.#resolveSshConnection = options.resolveSshConnection;
		this.#onStateUpdated = options.onStateUpdated;
	}

	getSessionState(sessionPath: string): Promise<TurnReviewSessionState> {
		return withSessionReview(sessionPath, "read", () => this.#snapshotStore.readSessionState(sessionPath));
	}

	async getFileDiff(request: TurnChangesGetDiffRequest): Promise<TurnFileDiffResult> {
		return withSessionReview<TurnFileDiffResult>(request.sessionPath, "read", async (review) => {
			const record = await readTurnChanges(review, request.turnId);
			const item = record?.files.find((file) => file.path === request.path);
			if (!item) return { status: "not-found" };
			return this.#readDiff(request.sessionPath, item);
		});
	}

	async #readDiff(sessionPath: string, item: TurnFileChangeItem): Promise<TurnFileDiffResult> {
		if (item.oversized) return { status: "oversized" };
		if (item.binary) {
			const [beforeBytes, afterBytes] = await Promise.all([
				item.beforeBlobId ? this.#snapshotStore.getBlob(sessionPath, item.beforeBlobId) : Promise.resolve(null),
				item.afterBlobId ? this.#snapshotStore.getBlob(sessionPath, item.afterBlobId) : Promise.resolve(null),
			]);
			return {
				status: "binary",
				...(beforeBytes ? { beforeBase64: Buffer.from(beforeBytes).toString("base64") } : {}),
				...(afterBytes ? { afterBase64: Buffer.from(afterBytes).toString("base64") } : {}),
			};
		}
		if (!item.afterBlobId) return { status: "missing-snapshot" };

		const afterBytes = await this.#snapshotStore.getBlob(sessionPath, item.afterBlobId);
		if (!afterBytes) return { status: "missing-snapshot" };

		let beforeBytes: Uint8Array | null = null;
		if (item.status === "M") {
			if (!item.beforeBlobId) return { status: "missing-snapshot" };
			beforeBytes = await this.#snapshotStore.getBlob(sessionPath, item.beforeBlobId);
			if (!beforeBytes) return { status: "missing-snapshot" };
		}

		const beforeText = beforeBytes ? textDecoder.decode(beforeBytes) : "";
		const afterText = textDecoder.decode(afterBytes);
		return {
			status: "ok",
			patch: buildUnifiedFilePatch(item.path, item.status, beforeText, afterText),
		};
	}

	async applyFiles(request: TurnChangesApplyFilesRequest): Promise<TurnApplyFilesResult> {
		return withSessionReview(request.sessionPath, "write", async (review) => {
			const record = await readTurnChanges(review, request.turnId);
			if (!record || request.cwd !== review.row.cwd) throw new Error(mainT("runtime.managedProjectRejected"));
			return this.#applyFiles(request, record, review);
		});
	}

	async #applyFiles(
		request: TurnChangesApplyFilesRequest,
		record: TurnFileChangesRecord,
		review: SessionReview,
	): Promise<TurnApplyFilesResult> {
		const sourceFiles = record.files;
		const currentState = (await this.#snapshotStore.readSessionState(request.sessionPath)).turns[request.turnId] ?? {
			revertedPaths: [],
			feedback: { comments: [], note: "" },
		};
		const revertedSet = new Set(currentState.revertedPaths);
		const wanted = new Set(request.paths);
		for (const path of wanted) assertSafeRelativePath(path);
		const selected = sourceFiles.filter((file) => wanted.has(file.path) && file.reversible);
		if (
			!wanted.size ||
			selected.length !== wanted.size ||
			new Set(selected.map((file) => file.path)).size !== wanted.size
		)
			throw new Error(mainT("runtime.managedProjectRejected"));
		const targets = selected.filter((file) => revertedSet.has(file.path) === (request.direction === "restore"));
		if (targets.length === 0) {
			return { status: "done", revertedPaths: currentState.revertedPaths };
		}

		const filePort = this.#resolveFilePort(review.row.cwd, review.check);

		// Preload required blobs before mutating any file on disk.
		const planned: Array<{
			readonly item: TurnFileChangeItem;
			readonly targetBytes: Uint8Array | null;
		}> = [];
		for (const item of targets) {
			if (request.direction === "revert") {
				if (item.status === "A") {
					planned.push({ item, targetBytes: null });
				} else {
					if (!item.beforeBlobId) throw new Error(`Missing before snapshot for ${item.path}`);
					const bytes = await this.#snapshotStore.getBlob(request.sessionPath, item.beforeBlobId);
					if (!bytes) throw new Error(`Snapshot expired for ${item.path}`);
					planned.push({ item, targetBytes: bytes });
				}
			} else {
				if (!item.afterBlobId) throw new Error(`Missing after snapshot for ${item.path}`);
				const bytes = await this.#snapshotStore.getBlob(request.sessionPath, item.afterBlobId);
				if (!bytes) throw new Error(`Snapshot expired for ${item.path}`);
				planned.push({ item, targetBytes: bytes });
			}
		}

		// Guarded rollback/restore: verify disk contents still match expected hash unless forced.
		if (!request.force) {
			const conflicts: string[] = [];
			for (const { item } of planned) {
				review.check();
				const currentBytes = await filePort.tryReadFile(item.path);
				const currentHash = currentBytes ? sha256Hex(currentBytes) : null;
				const expectedHash =
					request.direction === "revert" ? item.afterHash : item.status === "A" ? null : item.beforeHash;
				if (currentHash !== expectedHash) conflicts.push(item.path);
			}
			if (conflicts.length > 0) {
				return { status: "conflict", paths: conflicts };
			}
		}

		await review.authorize();
		for (const { item, targetBytes } of planned) {
			review.check();
			if (targetBytes === null) {
				await filePort.deleteFile(item.path);
			} else {
				await filePort.writeFile(item.path, targetBytes);
			}
		}

		const updatedState = await this.#snapshotStore.updateTurnState(request.sessionPath, request.turnId, (prev) => {
			review.check();
			const nextReverted = new Set(prev.revertedPaths);
			for (const { item } of planned) {
				if (request.direction === "revert") nextReverted.add(item.path);
				else nextReverted.delete(item.path);
			}
			return { ...prev, revertedPaths: [...nextReverted] };
		});

		review.check();
		this.#onStateUpdated?.({
			sessionPath: request.sessionPath,
			turnId: request.turnId,
			revertedPaths: updatedState.revertedPaths,
			feedback: updatedState.feedback,
		});

		return { status: "done", revertedPaths: updatedState.revertedPaths };
	}

	async saveFeedback(request: TurnChangesSaveFeedbackRequest): Promise<TurnReviewTurnState> {
		return withSessionReview(request.sessionPath, "write", async (review) => {
			if (!(await readTurnChanges(review, request.turnId))) throw new Error(mainT("runtime.managedProjectRejected"));
			const updated = await this.#snapshotStore.updateTurnState(request.sessionPath, request.turnId, (prev) => {
				review.check();
				return { ...prev, feedback: request.feedback };
			});
			review.check();
			this.#onStateUpdated?.({
				sessionPath: request.sessionPath,
				turnId: request.turnId,
				revertedPaths: updated.revertedPaths,
				feedback: updated.feedback,
			});
			return updated;
		});
	}

	#resolveFilePort(cwd: string, check: () => void): TargetFilePort {
		const location = parseProjectLocation(cwd);
		if (location.kind === "ssh") {
			if (!this.#resolveSshConnection) {
				throw new Error("SSH connection resolver is unavailable for remote turn rollback");
			}
			return createSshFilePort(this.#resolveSshConnection(location.hostId), location.remotePath, check);
		}
		return createLocalFilePort(cwd, check);
	}
}
