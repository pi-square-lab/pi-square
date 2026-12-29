import { ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { writeFileSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as knowledge from "@pi-square/runtime-knowledge";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { entries, provider, type ToolCall } from "../agent-runtime/managed-model.fixture.js";
import { KnowledgeService } from "./knowledge-service.js";
import { createKnowledgeRecords } from "./managed-records.js";
import { abortKnowledgeRound, isKnowledgeProcessing } from "./poller.js";

const state = await vi.hoisted(async () => {
	const fs = await import("node:fs/promises");
	const path = await import("node:path");
	const scratch = path.resolve(import.meta.dirname, "../../../../../.tmp");
	await fs.mkdir(scratch, { recursive: true });
	const home = await fs.mkdtemp(path.join(scratch, "knowledge-"));
	vi.stubEnv("PI_SQUARE_HOME", home);
	const { getPiSquareHomePath } = await import("@pi-square/action-rpc");
	getPiSquareHomePath();
	const root = path.join(home, "knowledges");
	const cwd = path.join(root, "processing_records");
	return {
		home,
		root,
		cwd,
		sessionDir: path.join(cwd, ".pi-square", "sessions"),
		modelKey: "local/offline",
		usage: [] as { inputTokens: number }[],
		tick: undefined as (() => Promise<void>) | undefined,
	};
});
vi.mock("toad-scheduler", () => ({
	AsyncTask: class {
		constructor(_name: string, run: () => Promise<void>) {
			state.tick = run;
		}
	},
	SimpleIntervalJob: class {},
	ToadScheduler: class {
		addSimpleIntervalJob() {}
		removeById() {
			state.tick = undefined;
		}
		stop() {}
	},
}));
vi.mock("electron", () => ({ BrowserWindow: { getAllWindows: () => [] } }));
vi.mock("../config/desktop-config-store.js", () => ({
	readDesktopConfig: async () => ({ knowledgeBase: { enabled: true, processingModelKey: state.modelKey } }),
}));
vi.mock("../ipc/fs.js", () => ({
	KB_PROCESSING_CWD: state.cwd,
	KB_PROCESSING_SESSION_DIR: state.sessionDir,
	readDesktopConfig: async () => ({
		knowledgeBase: { enabled: true, processingModelKey: state.modelKey, pollIntervalMinutes: 5 },
	}),
}));
vi.mock("../agent-runtime/host-services.js", () => ({
	getOrCreateSharedModelRuntime() {
		throw new Error("Unexpected Kernel");
	},
}));
vi.mock("../logger.js", () => ({ getAppLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }) }));
vi.mock("../i18n/index.js", () => ({ mainT: (key: string) => key }));
vi.mock("../app-monitor/app-monitor-service.js", () => ({
	recordKnowledgeBaseManualScan() {},
	recordKnowledgeBaseRetryFailed() {},
	recordKnowledgeBaseProcessingRound() {},
	recordKnowledgeBaseProcessingResult() {},
	recordKnowledgeBaseSnapshot() {},
	recordKnowledgeBaseProcessingUsage(usage: { inputTokens: number }) {
		state.usage.push(usage);
	},
}));
afterAll(async () => {
	vi.unstubAllEnvs();
	await rm(state.home, { recursive: true, force: true, maxRetries: 3 });
});
beforeEach(async () => {
	await rm(state.root, { recursive: true, force: true, maxRetries: 3 });
	state.usage.length = 0;
	state.modelKey = "local/offline";
	state.tick = undefined;
});
async function setup(deny = false) {
	const tools = new Map<number, ToolCall>();
	const fixture = await provider(tools, new Map());
	const grant = new AbortController();
	const batchGrant = new AbortController();
	const service = new KnowledgeService({
		root: state.root,
		subject: "isolated",
		entries,
		model: fixture.model,
		resolveCredential: async () => "isolated",
		useProxy: false,
		signal: grant.signal,
		authorize: () => (deny ? undefined : batchGrant.signal),
	});
	const path = join(knowledge.rawsDir(state.root), "manual", "guide.md");
	await mkdir(join(knowledge.rawsDir(state.root), "manual"), { recursive: true });
	await writeFile(path, "original text");
	const page = (body: string, id?: string) => ({
		source: "manual",
		source_path: "manual/guide.md",
		source_hash: knowledge.hashContent(body),
		path: "主题/说明.md",
		title: "使用说明",
		summary: "操作手册",
		tags: ["手册"],
		body,
		id,
	});
	return { ...fixture, service, tools, path, page, grant, batchGrant };
}

async function seedQuarantine(page: Awaited<ReturnType<typeof setup>>["page"]) {
	await knowledge.ensureKnowledgeDirs(state.root);
	const now = "2026-07-31T00:00:00.000Z";
	await knowledge.writeKnowledgePage(state.root, page("last successful text"), now);
	await knowledge.rebuildAllCaches(state.root);
	const { source_path, source_hash } = page("original text");
	await knowledge.writeFailures(state.root, {
		version: 1,
		entries: {
			[source_path]: {
				source_path,
				source_hash,
				attempts: 3,
				first_failed_at: now,
				last_failed_at: now,
				quarantined: true,
			},
		},
	});
	const [previous] = (await knowledge.scanWikiPages(state.root)).pages;
	const ledger = await readFile(knowledge.failuresPath(state.root), "utf8");
	return {
		id: previous.frontmatter.id,
		async assertPreserved() {
			expect(await readFile(knowledge.failuresPath(state.root), "utf8")).toBe(ledger);
			expect((await knowledge.scanWikiPages(state.root)).pages).toEqual([previous]);
		},
	};
}

it("未授权的手动整理和轮询均不启用旧加工宿主", async () => {
	const { calls } = await setup();
	const unbound = new KnowledgeService();
	await expect(unbound.scanNow()).rejects.toThrow("runtime.knowledgeUnavailable");
	await unbound.reload();
	expect(state.tick).toBeUndefined();
	expect(calls).toEqual([]);
	expect(await readdir(state.cwd)).toEqual([]);
});

it.each(["missing", "unbound", "revoked", "mismatch", "denied"])(
	"重试在 %s 时不清空隔离记录和上次成功页",
	async (mode) => {
		const { service, grant, calls, page } = await setup(mode === "denied");
		const prior = await seedQuarantine(page);
		if (mode === "missing") state.modelKey = "";
		if (mode === "mismatch") state.modelKey = "local/other";
		if (mode === "revoked") grant.abort();
		const result = (mode === "unbound" ? new KnowledgeService() : service).retryFailed();
		if (mode === "missing") await expect(result).resolves.toEqual({ skipped: true, reason: "no-model" });
		else await expect(result).rejects.toThrow("runtime.knowledgeUnavailable");
		await prior.assertPreserved();
		expect(calls).toEqual([]);
	},
);

it("没有模型时仍可维护派生索引，且不会调度加工", async () => {
	const { page, calls } = await setup();
	const prior = await seedQuarantine(page);
	await rm(knowledge.manifestPath(state.root));
	state.modelKey = "";
	const unbound = new KnowledgeService();
	await unbound.reload();
	expect((await knowledge.readManifest(state.root)).pages).toMatchObject([{ id: prior.id }]);
	expect(state.tick).toBeUndefined();
	await prior.assertPreserved();
	expect(calls).toEqual([]);
});

it("已隔离更新仅在手动重试时派发，受管写页成功后才按原 ID 解除隔离", async () => {
	const { service, page, calls, tools, path } = await setup();
	const prior = await seedQuarantine(page);
	expect(await service.scanNow()).toEqual({ skipped: true });
	expect(calls).toEqual([]);
	await prior.assertPreserved();
	tools.set(1, { name: "kb_read_source", input: { path } });
	tools.set(2, { name: "kb_write_page", input: page("original text", prior.id) });
	expect(await service.retryFailed()).toEqual({ skipped: false });
	expect((await knowledge.scanWikiPages(state.root)).pages).toMatchObject([
		{ body: "original text", frontmatter: { id: prior.id } },
	]);
	expect((await knowledge.readFailures(state.root)).entries).toEqual({});
	expect(await service.listFileStatuses()).toMatchObject({ "manual/guide.md": { status: "processed" } });
	expect(calls).toHaveLength(3);
}, 20000);

it.each(["cancel", "revoke", "provider"])(
	"隔离重试途中 %s 时原失败账与成功页保持不变",
	async (mode) => {
		const { service, page, calls, batchGrant, held, failures } = await setup();
		const prior = await seedQuarantine(page);
		if (mode === "provider") failures.add(1);
		else held.add(1);
		const result = service.retryFailed().then(
			() => "done",
			() => "failed",
		);
		try {
			if (mode !== "provider") {
				await expect.poll(() => calls.length, { timeout: 10000 }).toBe(1);
				await prior.assertPreserved();
				expect(await service.retryFailed()).toEqual({ skipped: true });
				expect(isKnowledgeProcessing()).toBe(true);
				if (mode === "cancel") await abortKnowledgeRound();
				else batchGrant.abort();
			}
			expect(await result).toBe(mode === "cancel" ? "done" : "failed");
			expect(calls).toHaveLength(1);
			await prior.assertPreserved();
			expect(await service.listFileStatuses()).toMatchObject({ "manual/guide.md": { status: "failed" } });
		} finally {
			await abortKnowledgeRound();
		}
	},
	20000,
);

it("隔离项已写页后进程失败，保留失败账但实际成功页可见，重试不重复写入", async () => {
	const { service, page, calls, tools, path, failures } = await setup();
	const prior = await seedQuarantine(page);
	tools.set(1, { name: "kb_read_source", input: { path } });
	tools.set(2, { name: "kb_write_page", input: page("original text", prior.id) });
	failures.add(3);
	await expect(service.retryFailed()).rejects.toThrow();
	expect((await knowledge.readFailures(state.root)).entries["manual/guide.md"]).toMatchObject({
		attempts: 3,
		quarantined: true,
	});
	expect((await knowledge.scanWikiPages(state.root)).pages).toMatchObject([
		{ body: "original text", frontmatter: { id: prior.id } },
	]);
	expect(await service.listFileStatuses()).toMatchObject({ "manual/guide.md": { status: "processed" } });
	expect(await service.retryFailed()).toEqual({ skipped: true });
	expect(calls).toHaveLength(3);
}, 20000);

it("手动整理通过受管进程读原文和写页，变更后沿用原 ID，未变化不再派发", async () => {
	const { tools, service, calls, path, page } = await setup();
	tools.set(1, { name: "todo", input: { action: "list" } });
	tools.set(2, { name: "kb_list_available_tags", input: {} });
	tools.set(3, { name: "todo", input: { action: "update", id: 1, status: "in_progress" } });
	tools.set(4, { name: "kb_read_source", input: { path } });
	tools.set(5, { name: "kb_write_page", input: page("original text") });
	tools.set(6, { name: "todo", input: { action: "update", id: 1, status: "done" } });
	expect(await service.scanNow()).toEqual({ skipped: false });
	expect(calls).toHaveLength(7);
	expect(calls[1]).toContain("新建 wiki 页");
	expect(calls[4]).toContain("original text");
	expect(calls[5]).toContain("kb_write_page create ok");
	expect(state.usage.map((item) => item.inputTokens)).toEqual(Array(7).fill(8));
	const [first] = (await knowledge.scanWikiPages(state.root)).pages;
	expect(first.body).toBe("original text");
	expect(await service.listFileStatuses()).toMatchObject({ "manual/guide.md": { status: "processed" } });
	expect(await readFile(knowledge.indexMapPath(state.root), "utf8")).toContain(first.frontmatter.id);
	await writeFile(path, "updated text");
	expect(await service.listFileStatuses()).toMatchObject({ "manual/guide.md": { status: "stale" } });
	tools.set(8, { name: "kb_read_source", input: { path } });
	tools.set(9, { name: "kb_write_page", input: page("updated text", first.frontmatter.id) });
	await service.scanNow();
	expect((await knowledge.scanWikiPages(state.root)).pages).toMatchObject([
		{ body: "updated text", frontmatter: { id: first.frontmatter.id, created_at: first.frontmatter.created_at } },
	]);
	expect(await service.scanNow()).toEqual({ skipped: true });
	expect(calls).toHaveLength(10);
	const files = await readdir(state.sessionDir, { recursive: true });
	expect(files.filter((name) => name.endsWith("receipts.sqlite"))).toHaveLength(2);
	expect(files.some((name) => name.endsWith(".jsonl"))).toBe(false);
	await expect(service.clearRecords()).rejects.toThrow("sessionClear.incomplete");
	await expect(service.clearWiki()).rejects.toThrow("sessionClear.incomplete");
	expect((await knowledge.readManifest(state.root)).pages).toHaveLength(1);
}, 30000);

it("不能从回复推断成功，未读写页及伪造来源均无效果，重试恢复原文件", async () => {
	const { tools, service, path, page, calls } = await setup();
	tools.set(1, { name: "kb_write_page", input: page("original text") });
	tools.set(2, { name: "kb_read_source", input: { path } });
	tools.set(3, { name: "kb_write_page", input: { ...page("original text"), source_path: "manual/another.md" } });
	await service.scanNow();
	expect((await knowledge.scanWikiPages(state.root)).pages).toEqual([]);
	expect((await knowledge.readFailures(state.root)).entries["manual/guide.md"].attempts).toBe(1);
	expect(calls[3]).toContain("failed");
	tools.set(5, { name: "kb_read_source", input: { path } });
	tools.set(6, { name: "kb_write_page", input: page("original text") });
	await service.retryFailed();
	expect((await knowledge.readFailures(state.root)).entries).toEqual({});
	expect(await service.listFileStatuses()).toMatchObject({ "manual/guide.md": { status: "processed" } });
}, 30000);

it.each(["cancel", "revoke", "provider"] as const)(
	"知识轮次 %s 结束在途工作且不惩罚原文",
	async (mode) => {
		const { service, grant, held, failures, calls, disconnected } = await setup();
		if (mode === "provider") failures.add(1);
		else held.add(1);
		const pending = service.scanNow();
		if (mode === "provider") await expect(pending).rejects.toThrow();
		else {
			const outcome = pending.then(
				() => "ok",
				() => "failed",
			);
			await expect.poll(() => calls.length, { timeout: 10000 }).toBe(1);
			if (mode === "cancel") await abortKnowledgeRound();
			else grant.abort();
			expect(await outcome).toBe(mode === "cancel" ? "ok" : "failed");
			await expect.poll(() => disconnected.has(1)).toBe(true);
			const [directory] = await readdir(state.sessionDir);
			const receipts = join(state.sessionDir, directory, "physical-operations", "receipts.sqlite");
			await rename(receipts, `${receipts}.released`);
			await rename(`${receipts}.released`, receipts);
		}
		expect(calls).toHaveLength(1);
		expect(isKnowledgeProcessing()).toBe(false);
		expect((await knowledge.readFailures(state.root)).entries).toEqual({});
		expect((await knowledge.scanWikiPages(state.root)).pages).toEqual([]);
	},
	20000,
);

it.each(["host", "worker"] as const)(
	"写页后 %s 强退保留原页面、刷新索引，重扫不重发",
	async (role) => {
		const { service, tools, calls, path, page, held } = await setup();
		tools.set(1, { name: "kb_read_source", input: { path } });
		tools.set(2, { name: "kb_write_page", input: page("original text") });
		held.add(3);
		const spawned = channel("tracing:child_process.spawn:end");
		const children: ChildProcess[] = [];
		const observe = (event: unknown) => {
			if (!event || typeof event !== "object" || !("process" in event) || !(event.process instanceof ChildProcess))
				return;
			const child = event.process;
			if (child.spawnargs.includes(join(entries, `text-${role}.mjs`))) children.push(child);
		};
		spawned.subscribe(observe);
		const outcome = service.scanNow().then(
			() => "ok",
			() => "interrupted",
		);
		try {
			await expect.poll(() => calls.length, { timeout: 10000 }).toBe(3);
			expect(children).toHaveLength(1);
			expect(children[0].kill("SIGKILL")).toBe(true);
			expect(await outcome).toBe("interrupted");
		} finally {
			spawned.unsubscribe(observe);
			await abortKnowledgeRound();
		}
		const [original] = (await knowledge.scanWikiPages(state.root)).pages;
		expect(original.body).toBe("original text");
		expect((await knowledge.readFailures(state.root)).entries).toEqual({});
		expect(await service.scanNow()).toEqual({ skipped: true });
		expect(await service.listFileStatuses()).toMatchObject({ "manual/guide.md": { status: "processed" } });
		expect((await knowledge.readManifest(state.root)).pages.map((page) => page.id)).toEqual([
			original.frontmatter.id,
		]);
		expect(calls).toHaveLength(3);
	},
	25000,
);

it("两批并行共享一套物理收据和写页器，互相不能读取对方材料", async () => {
	const { service, tools, calls, path, model, grant } = await setup();
	for (let i = 0; i < 20; i++)
		await writeFile(join(knowledge.rawsDir(state.root), "manual", `a-${i}.md`), `part-${i}`);
	tools.set(1, { name: "kb_read_source", input: { path } });
	await service.scanNow();
	expect(calls).toHaveLength(3);
	expect(calls.join("\n")).not.toContain("original text");
	expect(calls.some((call) => call.includes("failed"))).toBe(true);
	const files = await readdir(state.sessionDir, { recursive: true });
	expect(files.filter((name) => name.endsWith("receipts.sqlite"))).toHaveLength(1);
	expect(files.filter((name) => name.endsWith(".pi"))).toHaveLength(2);
	expect(Object.keys((await knowledge.readFailures(state.root)).entries)).toHaveLength(21);
	const reader = (subject: string) =>
		createKnowledgeRecords({
			root: state.root,
			entries,
			model,
			subject,
			signal: grant.signal,
			verify: () => grant.signal.throwIfAborted(),
		});
	const cold = reader("isolated");
	const rows = await cold.list();
	expect(rows).toHaveLength(2);
	expect(await reader("other").list()).toEqual([]);
	const [a, b] = rows;
	const last = await cold.readPage(a.path, a.id, { limit: 1 });
	expect(last.entries).toHaveLength(1);
	expect(last.before).toBeTruthy();
	const previous = { limit: 40, before: last.before };
	const first = await cold.readPage(a.path, a.id, previous);
	expect(first.before).toBeUndefined();
	expect(first.entries.length + 1).toBe(last.total);
	expect(first.revision).toBe(last.revision);
	expect((await reader("isolated").readPage(a.path, a.id, { limit: 40 })).entries).toEqual([
		...first.entries,
		...last.entries,
	]);
	await expect(cold.readPage(a.path, b.id, { limit: 1 })).rejects.toThrow();
	await expect(cold.readPage(b.path, b.id, previous)).rejects.toThrow(/cursor/);
	await expect(reader("isolated").readPage(a.path, a.id, previous)).rejects.toThrow(/cursor/);
	await expect(reader("other").readPage(a.path, a.id, { limit: 1 })).rejects.toThrow();
	await expect(cold.readPage(a.path, a.id, { limit: 129 })).rejects.toThrow(/limit/);
	const [round] = await readdir(state.sessionDir);
	const directory = join(state.sessionDir, round);
	const index = join(directory, "knowledge-history-v1.json");
	const saved = await readFile(index, "utf8");
	expect(saved).not.toMatch(/original text|agent|guide.md|isolated|127\.0\.0\.1/);
	const alias = join(state.sessionDir, "37e2c9ed-0db1-4caf-aee9-dc3b68e14442");
	await symlink(directory, alias, process.platform === "win32" ? "junction" : "dir");
	await expect(cold.lookup(a.path.replace(directory, alias))).rejects.toThrow("Invalid knowledge directory");
	// 线程拿到了原授权；若只在派发前检查，下面的只读页会在材料索引被换掉后仍被交付。
	const replaceIndex = () => writeFileSync(index, JSON.stringify({ ...JSON.parse(saved), materials: "0".repeat(64) }));
	process.once("worker", replaceIndex);
	try {
		await expect(cold.readPage(a.path, a.id, previous)).rejects.toThrow("Retired record binding");
	} finally {
		process.off("worker", replaceIndex);
	}
	expect(await cold.list()).toEqual([]);
	await expect(cold.readPage(a.path, a.id, previous)).rejects.toThrow(/cursor/);
	await writeFile(index, saved);
	grant.abort();
	await expect(cold.readPage(a.path, a.id, previous)).rejects.toThrow();
	expect(calls).toHaveLength(3);
}, 20000);

it("轮询使用服务显式装配，写页后撤权再触发不回退 Kernel", async () => {
	const { service, calls, tools, grant, path, page } = await setup();
	tools.set(1, { name: "kb_read_source", input: { path } });
	tools.set(2, { name: "kb_write_page", input: page("original text") });
	vi.stubEnv("PI_SQUARE_KNOWLEDGE_DISABLED", "");
	vi.stubEnv("PI_SQUARE_KB_OCR_CONCURRENCY", "1");
	await service.reload();
	const lateTick = state.tick!;
	await lateTick();
	expect(await service.listFileStatuses()).toMatchObject({ "manual/guide.md": { status: "processed" } });
	grant.abort();
	await writeFile(path, "changed");
	expect(state.tick).toBeUndefined();
	await expect(lateTick()).rejects.toThrow("runtime.knowledgeUnavailable");
	expect(calls).toHaveLength(3);
	expect(await service.listFileStatuses()).toMatchObject({ "manual/guide.md": { status: "stale" } });
}, 20000);

it("拒绝不匹配模型和已撤回授权，未派发模型也不回退旧加工", async () => {
	const { service, calls, grant } = await setup();
	state.modelKey = "local/other";
	await expect(service.scanNow()).rejects.toThrow("runtime.knowledgeUnavailable");
	state.modelKey = "local/offline";
	grant.abort();
	await expect(service.scanNow()).rejects.toThrow("runtime.knowledgeUnavailable");
	expect(calls).toEqual([]);
	expect((await knowledge.readFailures(state.root)).entries).toEqual({});
});
