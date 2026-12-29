import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { KnowledgeProcessingUsage } from "@pi-square/coding-agent/composition";
import * as knowledge from "@pi-square/runtime-knowledge";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	KnowledgeRoundController,
	type KnowledgeRoundEffects,
	type KnowledgeRoundLogger,
} from "./knowledge-round-controller.js";
import type { KnowledgeAuthority, runManagedKnowledgeRound } from "./managed-round.js";

const NOW = "2026-07-31T00:00:00.000Z";
const MODEL_KEY = "provider/processing-model";
const worker = vi.hoisted(() => vi.fn<typeof runManagedKnowledgeRound>());
vi.mock("./managed-round.js", () => ({ runManagedKnowledgeRound: worker }));
vi.mock("../i18n/index.js", () => ({ mainT: (key: string) => key }));
describe("KnowledgeRoundController", () => {
	const directories: string[] = [];

	afterEach(async () => {
		for (const directory of directories.splice(0).reverse()) {
			await rm(directory, { recursive: true, force: true });
		}
	});

	it("runs real multi-batch knowledge operations and records successful side effects", async () => {
		const root = await temporaryDirectory("knowledge-round-success-");
		const pages = await createRawFixtures(root, 21);
		await knowledge.writeFailures(root, {
			version: 1,
			entries: {
				[pages[0].source_path]: {
					source_hash: pages[0].source_hash,
					source_path: pages[0].source_path,
					attempts: 2,
					first_failed_at: "2026-07-29T00:00:00.000Z",
					last_failed_at: "2026-07-30T00:00:00.000Z",
					quarantined: false,
				},
			},
		});
		simulatedWorker(pages);
		const fixture = createControllerFixture(root);

		await expect(fixture.run(2)).resolves.toEqual({ skipped: false });

		await vi.waitFor(() => {
			expect(fixture.effects.processingResults).toEqual([{ filesProcessed: 21, filesFailed: 0 }]);
			expect(fixture.effects.snapshots).toEqual([{ kbCount: 1, totalSourceFiles: 21, wikiPageCount: 21 }]);
		});
		const [{ pages: writtenPages }, manifest, failures] = await Promise.all([
			knowledge.scanWikiPages(root),
			knowledge.readManifest(root),
			knowledge.readFailures(root),
		]);
		expect(writtenPages).toHaveLength(21);
		expect(manifest.pages).toHaveLength(21);
		expect(failures.entries).toEqual({});
		expect(fixture.effects.processingChanges).toEqual([true, false]);
		expect(fixture.effects.processingRounds).toBe(1);
		expect(fixture.effects.usages).toHaveLength(2);
		expect(fixture.effects.statusChanges).toBeGreaterThanOrEqual(2);
		expect(fixture.rawsLockEvents).toEqual([`begin:${root}`, `end:${root}`]);
		expect(fixture.controller.isRunning()).toBe(false);
		expect(fixture.controller.isProcessing()).toBe(false);
	});

	it("preserves partial writes but skips final reconciliation after a batch failure", async () => {
		const root = await temporaryDirectory("knowledge-round-failure-");
		const pages = await createRawFixtures(root, 21);
		simulatedWorker(pages, { failBatchIndex: 1 });
		const fixture = createControllerFixture(root);

		await expect(fixture.run(1)).rejects.toThrow("provider failed for batch 1");

		const [{ pages: writtenPages }, failures] = await Promise.all([
			knowledge.scanWikiPages(root),
			knowledge.readFailures(root),
		]);
		expect(writtenPages).toHaveLength(20);
		expect(failures.entries).toEqual({});
		expect(fixture.effects.processingChanges).toEqual([true, false]);
		expect(fixture.effects.processingRounds).toBe(1);
		expect(fixture.effects.usages).toHaveLength(1);
		expect(fixture.effects.processingResults).toEqual([]);
		expect(fixture.effects.snapshots).toEqual([]);
		expect(fixture.rawsLockEvents).toEqual([`begin:${root}`, `end:${root}`]);
		expect(fixture.controller.isRunning()).toBe(false);
		expect(fixture.controller.isProcessing()).toBe(false);
	});

	it("一批失败后不再启动排队批次，等待其余活动写者退出才释放原文锁", async () => {
		const root = await temporaryDirectory("knowledge-round-drain-");
		const pages = await createRawFixtures(root, 41);
		const sessions = simulatedWorker(pages, { blockedBatchCount: 1, failBatchIndex: 1 });
		const fixture = createControllerFixture(root);
		await expect(fixture.run(2)).rejects.toThrow("provider failed for batch 1");
		expect(sessions.events).toEqual(["start:0", "start:1", "end:1", "abort:0", "end:0"]);
		expect(fixture.rawsLockEvents).toEqual([`begin:${root}`, `end:${root}`]);
		expect((await knowledge.scanWikiPages(root)).pages).toEqual([]);
	});

	it("aborts the active session, skips queued batches, and completes cleanup without failure accounting", async () => {
		const root = await temporaryDirectory("knowledge-round-abort-");
		const pages = await createRawFixtures(root, 41);
		const sessions = simulatedWorker(pages, { blockedBatchCount: 2 });
		const fixture = createControllerFixture(root);

		const runPromise = fixture.run(2);
		await sessions.firstRunStarted;
		expect(await fixture.run(2)).toEqual({ skipped: true });
		await fixture.controller.abort();
		expect(sessions.events).toEqual(["start:0", "start:1", "abort:0", "abort:1", "end:0", "end:1"]);
		await expect(runPromise).resolves.toEqual({ skipped: false });

		await vi.waitFor(() => {
			expect(fixture.effects.snapshots).toEqual([{ kbCount: 1, totalSourceFiles: 41, wikiPageCount: 0 }]);
		});
		const [{ pages: writtenPages }, failures] = await Promise.all([
			knowledge.scanWikiPages(root),
			knowledge.readFailures(root),
		]);
		expect(writtenPages).toEqual([]);
		expect(failures.entries).toEqual({});
		expect(fixture.effects.processingChanges).toEqual([true, false]);
		expect(fixture.effects.processingResults).toEqual([]);
		expect(fixture.effects.usages).toEqual([]);
		expect(fixture.effects.statusChanges).toBe(1);
		expect(fixture.rawsLockEvents).toEqual([`begin:${root}`, `end:${root}`]);
		expect(fixture.controller.isRunning()).toBe(false);
		expect(fixture.controller.isProcessing()).toBe(false);
	});

	it("没有模型仍能维护索引、读取快照，不会误派发加工", async () => {
		const root = await temporaryDirectory("knowledge-maintenance-");
		const [page] = await createRawFixtures(root, 1);
		const fixture = createControllerFixture(root);
		await fixture.controller.runMaintenance(async (directory) => {
			await knowledge.writeKnowledgePage(directory, page, NOW);
			await knowledge.rebuildAllCaches(directory);
			expect(await fixture.run(1)).toEqual({ skipped: true });
		});
		expect(await fixture.controller.run()).toEqual({ skipped: true, reason: "no-model" });
		await fixture.controller.recordCurrentSnapshot();
		expect(fixture.effects.snapshots).toEqual([{ kbCount: 1, totalSourceFiles: 1, wikiPageCount: 1 }]);
		expect(fixture.rawsLockEvents).toEqual([]);
		expect(fixture.effects.processingChanges).toEqual([]);
	});

	it("受管批次已退出、原文解锁时撤权也不得对账", async () => {
		const root = await temporaryDirectory("knowledge-late-revoke-");
		await createRawFixtures(root, 1);
		const grant = new AbortController();
		worker.mockImplementationOnce(async (_, options) => {
			await options.runBatches(async () => {});
			return grant.signal;
		});
		const fixture = createControllerFixture(root, () => grant.abort(new Error("revoked")));
		await expect(fixture.run(1)).rejects.toThrow("revoked");
		expect(fixture.effects.processingResults).toEqual([]);
		expect((await knowledge.readFailures(root)).entries).toEqual({});
		expect(fixture.controller.isRunning()).toBe(false);
	});

	async function temporaryDirectory(prefix: string): Promise<string> {
		const directory = await mkdtemp(join(tmpdir(), prefix));
		directories.push(directory);
		return directory;
	}
});
interface WorkerOptions {
	readonly failBatchIndex?: number;
	readonly blockedBatchCount?: number;
}
// 只替换宿主进程边界，保留批次调度、原文锁、持久化和对账。真实进程另由 managed-round.test.ts 验证。
function simulatedWorker(pages: readonly knowledge.WritePageRequest[], options: WorkerOptions = {}) {
	const firstRunStarted = deferred();
	const events: string[] = [];
	worker.mockImplementationOnce(async (authority, { root, runBatches, batches, signal, usage }) => {
		const writer = await knowledge.createKnowledgePageWriter(root);
		await runBatches(async (index) => {
			events.push(`start:${index}`);
			try {
				if (index < (options.blockedBatchCount ?? 0)) {
					if (index + 1 === options.blockedBatchCount) firstRunStarted.resolve();
					await new Promise<void>((done) =>
						signal.addEventListener(
							"abort",
							() => {
								events.push(`abort:${index}`);
								done();
							},
							{ once: true },
						),
					);
					return;
				}
				if (index === options.failBatchIndex) throw new Error(`provider failed for batch ${index}`);
				const paths = new Set(knowledge.attemptedFiles(batches[index]).map((item) => item.source_path));
				for (const page of pages) if (paths.has(page.source_path)) await writer.write(page, NOW);
				usage(USAGE);
			} finally {
				events.push(`end:${index}`);
			}
		});
		return authority.signal;
	});
	return { firstRunStarted: firstRunStarted.promise, events };
}
interface EffectsFixture {
	readonly effects: KnowledgeRoundEffects;
	readonly processingChanges: boolean[];
	readonly usages: KnowledgeProcessingUsage[];
	readonly processingResults: Array<{ readonly filesProcessed: number; readonly filesFailed: number }>;
	readonly snapshots: Array<{
		readonly kbCount: number;
		readonly totalSourceFiles: number;
		readonly wikiPageCount: number;
	}>;
	processingRounds: number;
	statusChanges: number;
}
function createControllerFixture(root: string, onUnlock?: () => void) {
	const effects = createEffectsFixture();
	const rawsLockEvents: string[] = [];
	const logger: KnowledgeRoundLogger = {
		info() {},
		warn() {},
	};
	const controller = new KnowledgeRoundController({
		getKnowledgeRoot: () => root,
		sessionCwd: join(root, "processing-cwd"),
		sessionDir: join(root, "processing-sessions"),
		effects: effects.effects,
		rawsLock: {
			async begin(lockRoot) {
				rawsLockEvents.push(`begin:${lockRoot}`);
			},
			async end(lockRoot) {
				rawsLockEvents.push(`end:${lockRoot}`);
				onUnlock?.();
			},
		},
		logger,
		now: () => NOW,
	});
	const authority = {
		root,
		model: { provider: "provider", id: "processing-model" },
		signal: new AbortController().signal,
	} as KnowledgeAuthority;
	return {
		controller,
		run: (concurrency: number) => controller.run(MODEL_KEY, concurrency, "off", authority),
		effects,
		rawsLockEvents,
	};
}

function createEffectsFixture(): EffectsFixture {
	const fixture: EffectsFixture = {
		effects: {
			processingChanged(processing) {
				fixture.processingChanges.push(processing);
			},
			statusesChanged() {
				fixture.statusChanges += 1;
			},
			recordProcessingRound() {
				fixture.processingRounds += 1;
			},
			recordProcessingUsage(usage) {
				fixture.usages.push(usage);
			},
			recordProcessingResult(filesProcessed, filesFailed) {
				fixture.processingResults.push({ filesProcessed, filesFailed });
			},
			recordSnapshot(snapshot) {
				fixture.snapshots.push(snapshot);
			},
			reportDamagedPages() {},
		},
		processingChanges: [],
		usages: [],
		processingResults: [],
		snapshots: [],
		processingRounds: 0,
		statusChanges: 0,
	};
	return fixture;
}

async function createRawFixtures(root: string, count: number): Promise<knowledge.WritePageRequest[]> {
	const pages: knowledge.WritePageRequest[] = [];
	for (let index = 0; index < count; index += 1) {
		const sourcePath = `source/file-${String(index).padStart(2, "0")}.md`;
		const content = `content-${index}`;
		const rawPath = join(knowledge.rawsDir(root), sourcePath);
		await mkdir(dirname(rawPath), { recursive: true });
		await writeFile(rawPath, content, "utf8");
		pages.push({
			path: "topics/shared.md",
			source: "source",
			source_path: sourcePath,
			source_hash: knowledge.hashContent(content),
			tags: ["shared"],
			title: `Page ${index}`,
			summary: `Summary ${index}`,
			body: `# Page ${index}\n\n${content}`,
		});
	}
	return pages;
}

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
	let resolve!: () => void;
	const promise = new Promise<void>((settle) => {
		resolve = () => settle();
	});
	return { promise, resolve };
}

const USAGE: KnowledgeProcessingUsage = {
	inputTokens: 10,
	outputTokens: 20,
	cacheReadTokens: 3,
	cacheWriteTokens: 4,
	costTotal: 0.25,
};
