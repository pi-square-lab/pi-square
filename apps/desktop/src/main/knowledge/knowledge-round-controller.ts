import { readdir } from "node:fs/promises";
import type { KnowledgeProcessingUsage } from "@pi-square/coding-agent/composition";
import * as knowledge from "@pi-square/runtime-knowledge";
import { createAsyncExecutionGate } from "@pi-square/runtime-tools";
import { mainT } from "../i18n/index.js";
import type { KnowledgeAuthority } from "./managed-round.js";

const KB_MAX_FILES_PER_BATCH = 20;
const KB_MAX_BYTES_PER_BATCH = 8 * 1024 * 1024;

export interface KnowledgeRoundLogger {
	info(message: string): void;
	warn(message: string): void;
}

export interface KnowledgeRoundEffects {
	processingChanged(processing: boolean): void;
	statusesChanged(): void;
	recordProcessingRound(): void;
	recordProcessingUsage(usage: KnowledgeProcessingUsage): void;
	recordProcessingResult(filesProcessed: number, filesFailed: number): void;
	recordSnapshot(snapshot: {
		readonly kbCount: number;
		readonly totalSourceFiles: number;
		readonly wikiPageCount: number;
	}): void;
	reportDamagedPages(result: knowledge.RebuildResult): void;
}

export interface KnowledgeRoundRawsLock {
	begin(root: string): Promise<void>;
	end(root: string): Promise<void>;
}

export interface KnowledgeRoundControllerOptions {
	readonly getKnowledgeRoot: () => string;
	readonly sessionCwd: string;
	readonly sessionDir: string;
	readonly effects: KnowledgeRoundEffects;
	readonly rawsLock: KnowledgeRoundRawsLock;
	readonly logger: KnowledgeRoundLogger;
	readonly now?: () => string;
}

export interface KnowledgeRoundResult {
	readonly skipped: boolean;
	readonly reason?: "no-model";
}

/**
 * 控制器负责单轮互斥、批次并发与缓存对账；所有加工会话的生命周期由受管宿主独占。
 */
export class KnowledgeRoundController {
	private readonly now: () => string;
	private processing = false;
	private running = false;
	private currentRound: AbortController | undefined;
	private roundDone: Promise<void> | undefined;
	private cacheRebuildRunning = false;
	private cacheRebuildPending = false;
	private snapshotRunning = false;
	private snapshotPending = false;

	constructor(private readonly options: KnowledgeRoundControllerOptions) {
		this.now = options.now ?? (() => new Date().toISOString());
	}

	isProcessing(): boolean {
		return this.processing;
	}

	isRunning(): boolean {
		return this.running;
	}

	async abort(): Promise<void> {
		const round = this.currentRound;
		if (!round) return;
		const done = this.roundDone;
		round.abort();
		this.options.logger.info("aborting in-flight knowledge round");
		await done;
	}

	async run(
		modelKey?: string,
		agentConcurrency = 3,
		reasoningLevel?: string,
		managed?: KnowledgeAuthority,
		retryFailed = false,
	): Promise<KnowledgeRoundResult> {
		if (!modelKey || modelKey.indexOf("/") <= 0) {
			this.options.logger.info("no processing model configured, skipping round");
			return { skipped: true, reason: "no-model" };
		}
		if (
			!managed ||
			managed.signal.aborted ||
			modelKey !== `${managed.model.provider}/${managed.model.id}` ||
			(reasoningLevel !== undefined && reasoningLevel !== "off")
		)
			throw new Error(mainT("runtime.knowledgeUnavailable"));
		if (this.running) {
			this.options.logger.info("previous round still running, skipping this tick");
			return { skipped: true };
		}
		this.running = true;
		const round = new AbortController();
		this.currentRound = round;
		let markRoundDone!: () => void;
		this.roundDone = new Promise<void>((resolve) => {
			markRoundDone = resolve;
		});
		try {
			const root = this.options.getKnowledgeRoot();
			if (root !== managed.root) throw new Error(mainT("runtime.knowledgeUnavailable"));
			await knowledge.ensureKnowledgeDirs(root);
			managed.signal.throwIfAborted();
			const now = this.now();
			const prepared = await knowledge.prepareRound(root, now, { retryFailed });
			managed.signal.throwIfAborted();

			if (knowledge.isEmptyDiff(prepared.diff) && prepared.toReap.length === 0) {
				this.scheduleCurrentSnapshot();
				return { skipped: true };
			}
			this.options.effects.recordProcessingRound();
			this.setProcessing(true);
			this.options.logger.info(
				`processing round: +${prepared.diff.added.length} ~${prepared.diff.changed.length} ` +
					`moved=${prepared.diff.moved.length} del=${prepared.diff.deleted.length} reap=${prepared.toReap.length}`,
			);

			let lease = managed.signal;
			if (knowledge.diffNeedsProcessing(prepared.diff)) {
				lease = await this.runProcessingBatches(
					prepared.diff,
					root,
					modelKey,
					agentConcurrency,
					reasoningLevel,
					round,
					managed,
				);
			} else {
				this.options.logger.info("engineering-only round (moved/deleted/orphan reap), skipping LLM");
			}

			lease.throwIfAborted();
			await knowledge.finalizeRound(root, round.signal.aborted ? [] : prepared.toReap);
			lease.throwIfAborted();
			if (!round.signal.aborted) {
				const attempted = knowledge.attemptedFiles(prepared.diff);
				await knowledge.reconcileRoundFailures(root, attempted, now, AbortSignal.any([round.signal, lease]));
				this.scheduleProcessingOutcome(root, attempted);
			}
			this.scheduleCurrentSnapshot();
			this.options.effects.statusesChanged();
			this.options.logger.info("processing round complete");
			return { skipped: false };
		} finally {
			this.setProcessing(false);
			this.running = false;
			this.currentRound = undefined;
			markRoundDone();
			this.roundDone = undefined;
		}
	}

	async runMaintenance<T>(fn: (root: string) => Promise<T>): Promise<T> {
		await this.abort();
		if (this.running) throw new Error("知识库正在整理中，请稍后再试");
		this.running = true;
		try {
			const root = this.options.getKnowledgeRoot();
			await knowledge.ensureKnowledgeDirs(root);
			return await fn(root);
		} finally {
			this.running = false;
			this.options.effects.statusesChanged();
		}
	}

	async retryFailed(
		modelKey?: string,
		agentConcurrency = 3,
		reasoningLevel?: string,
		managed?: KnowledgeAuthority,
	): Promise<KnowledgeRoundResult> {
		return this.run(modelKey, agentConcurrency, reasoningLevel, managed, true);
	}

	async recordCurrentSnapshot(): Promise<void> {
		const root = this.options.getKnowledgeRoot();
		try {
			await knowledge.ensureKnowledgeDirs(root);
			const [kbCount, raws, wiki] = await Promise.all([
				countKnowledgeBaseDirs(root),
				knowledge.scanRaws(root),
				knowledge.scanWikiPages(root),
			]);
			this.options.effects.recordSnapshot({
				kbCount,
				totalSourceFiles: raws.length,
				wikiPageCount: wiki.pages.length,
			});
		} catch (error) {
			this.options.logger.warn(`record knowledge snapshot failed: ${errorMessage(error)}`);
		}
	}

	scheduleCurrentSnapshot(): void {
		if (this.snapshotRunning) {
			this.snapshotPending = true;
			return;
		}
		this.snapshotRunning = true;
		void (async () => {
			try {
				do {
					this.snapshotPending = false;
					await this.recordCurrentSnapshot();
				} while (this.snapshotPending);
			} finally {
				this.snapshotRunning = false;
			}
		})();
	}

	private setProcessing(next: boolean): void {
		if (this.processing === next) return;
		this.processing = next;
		this.options.effects.processingChanged(next);
	}

	private async runProcessingBatches(
		diff: knowledge.RawsDiff,
		root: string,
		modelKey: string,
		agentConcurrency: number,
		reasoningLevel: string | undefined,
		round: AbortController,
		managed: KnowledgeAuthority,
	): Promise<AbortSignal> {
		await this.options.rawsLock.begin(root);
		try {
			const batches = await knowledge.planProcessingBatches(diff, root, {
				maxFilesPerBatch: KB_MAX_FILES_PER_BATCH,
				maxBytesPerBatch: KB_MAX_BYTES_PER_BATCH,
			});
			this.options.logger.info(`processing in ${batches.length} batch(es), agent concurrency=${agentConcurrency}`);
			const { signal } = round;
			const runBatches = async (run: (index: number) => Promise<void>) => {
				const limit = createAsyncExecutionGate(agentConcurrency);
				let failure: { error: unknown } | undefined;
				// Promise.all 首错即退会提前解锁原文，且空出的槽会启动下一批。先停，再等所有写者退出。
				await Promise.all(
					batches.map((_, index) =>
						limit.run(async () => {
							if (signal.aborted) return;
							try {
								await run(index);
								if (!signal.aborted) await this.refreshCachesAndNotify(root);
							} catch (error) {
								failure ??= { error };
								round.abort();
							}
						}),
					),
				);
				if (failure) throw failure.error;
			};
			const { runManagedKnowledgeRound } = await import("./managed-round.js");
			try {
				return await runManagedKnowledgeRound(managed, {
					root,
					cwd: this.options.sessionCwd,
					sessionDir: this.options.sessionDir,
					modelKey,
					reasoningLevel,
					batches,
					signal,
					runBatches,
					usage: this.options.effects.recordProcessingUsage,
				});
			} catch (error) {
				// 已落页不会再次出现在 diff 中。失败时只重建派生索引，不能当作正常完成或重发写页。
				await this.refreshCachesAndNotify(root);
				throw error;
			}
		} finally {
			await this.options.rawsLock.end(root);
		}
	}

	private async refreshCachesAndNotify(root: string): Promise<void> {
		if (this.cacheRebuildRunning) {
			this.cacheRebuildPending = true;
			return;
		}
		this.cacheRebuildRunning = true;
		try {
			do {
				this.cacheRebuildPending = false;
				this.options.effects.reportDamagedPages(await knowledge.rebuildAllCaches(root));
				this.options.effects.statusesChanged();
			} while (this.cacheRebuildPending);
		} catch (error) {
			this.options.logger.warn(`interim cache rebuild failed: ${errorMessage(error)}`);
		} finally {
			this.cacheRebuildRunning = false;
		}
	}

	private scheduleProcessingOutcome(root: string, attempted: knowledge.AttemptedFile[]): void {
		if (attempted.length === 0) return;
		void (async () => {
			try {
				const [filesProcessed, failuresAfter] = await Promise.all([
					countProcessedFiles(root, attempted),
					knowledge.readFailures(root),
				]);
				this.options.effects.recordProcessingResult(
					filesProcessed,
					countQuarantinedAttempted(failuresAfter, attempted),
				);
			} catch (error) {
				this.options.logger.warn(`record knowledge processing outcome failed: ${errorMessage(error)}`);
			}
		})();
	}
}

async function countKnowledgeBaseDirs(root: string): Promise<number> {
	try {
		const entries = await readdir(knowledge.rawsDir(root), { withFileTypes: true });
		return entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith(".")).length;
	} catch {
		return 0;
	}
}

async function countProcessedFiles(root: string, attempted: knowledge.AttemptedFile[]): Promise<number> {
	if (attempted.length === 0) return 0;
	const { pages } = await knowledge.scanWikiPages(root);
	const presentByPath = new Map(
		pages
			.filter((page) => page.frontmatter.orphaned_at == null)
			.map((page) => [page.frontmatter.source_path, page.frontmatter.source_hash]),
	);
	return attempted.filter((file) => presentByPath.get(file.source_path) === file.source_hash).length;
}

function countQuarantinedAttempted(after: knowledge.FailuresRecord, attempted: knowledge.AttemptedFile[]): number {
	const attemptedPaths = new Set(attempted.map((file) => file.source_path));
	let count = 0;
	for (const [path, entry] of Object.entries(after.entries)) {
		if (!attemptedPaths.has(path) || !entry.quarantined) continue;
		count += 1;
	}
	return count;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
