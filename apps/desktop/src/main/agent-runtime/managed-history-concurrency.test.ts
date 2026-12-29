import { type ChildProcess, execFile } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { mkdir, rm, stat } from "node:fs/promises";
import { cpus, release, totalmem } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Worker } from "node:worker_threads";
import { afterAll, expect, it, vi } from "vitest";
import { DesktopRuntimeHost } from "./desktop-runtime-host.js";
import { entries, provider } from "./managed-model.fixture.js";
import { createManagedDesktopProject } from "./managed-project.js";

const root = await vi.hoisted(async () => {
	const fs = await import("node:fs/promises");
	const path = await import("node:path");
	const scratch = path.resolve(import.meta.dirname, "../../../../../.tmp/pi-square");
	await fs.mkdir(scratch, { recursive: true });
	const home = await fs.mkdtemp(path.join(scratch, "history-concurrency-"));
	vi.stubEnv("PI_SQUARE_HOME", home);
	vi.stubEnv("PI_SQUARE_CODING_AGENT_DIR", path.join(home, "agent"));
	return home;
});
vi.mock("../i18n/index.js", () => ({ mainT: (key: string) => key }));
afterAll(async () => {
	vi.unstubAllEnvs();
	await rm(root, { recursive: true, force: true, maxRetries: 3 });
});

// 每次重开都要重新核实全目录归属；不要把同一组的四条路径当成四次独立进程冷启。
const width = 4;
const cycles = 5;
const seedTurns = 21;
function quantiles(samples: number[]) {
	expect(samples).toHaveLength(width * cycles);
	const sorted = [...samples].sort((a, b) => a - b);
	const rank = (p: number) => Number(sorted[Math.ceil(p * sorted.length) - 1].toFixed(2));
	return { n: samples.length, p50: rank(0.5), p95: rank(0.95), max: rank(1) };
}

function observeProcesses() {
	const children: ChildProcess[] = [];
	const threads = { active: 0, peak: 0, started: 0 };
	const watch = (message: unknown) => {
		const child = (message as { process: ChildProcess }).process;
		child.once("spawn", () => {
			if (
				child.spawnargs.some(
					(arg) => arg === join(entries, "text-host.mjs") || arg === join(entries, "text-worker.mjs"),
				)
			)
				children.push(child);
		});
	};
	const reader = (thread: Worker) => {
		threads.started++;
		threads.peak = Math.max(threads.peak, ++threads.active);
		thread.once("exit", () => threads.active--);
	};
	const forks = channel("child_process");
	forks.subscribe(watch);
	process.on("worker", reader);
	return {
		children,
		threads,
		dispose() {
			forks.unsubscribe(watch);
			process.off("worker", reader);
		},
	};
}

// 仅采样当前测试进程及其三个受管子进程。工作集之和含共享页，不是整机物理内存峰值。
async function workingSet(children: ChildProcess[]) {
	const pids = [process.pid, ...children.map((child) => child.pid)];
	if (process.platform !== "win32") return;
	const { stdout } = await promisify(execFile)("pwsh", [
		"-NoProfile",
		"-NonInteractive",
		"-Command",
		`$ErrorActionPreference='Stop'; Get-Process -Id ${pids.join(",")} | ForEach-Object { $_.WorkingSet64 }`,
	]).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return { stdout: "" };
		throw error;
	});
	if (!stdout) return;
	const sizes = stdout.trim().split(/\s+/).map(Number);
	expect(sizes).toHaveLength(pids.length);
	return sizes.reduce((a, b) => a + b, 0);
}

it("四会话并发改树并停发，冷换代后离线尾页、活动支和原回执一致且无重复派发", async () => {
	const { calls, partial, model } = await provider(new Map(), new Map());
	const cwd = join(root, "project");
	const directory = join(root, "sessions");
	await Promise.all([mkdir(cwd), mkdir(directory)]);
	const lease = new AbortController();
	const pause = new AbortController();
	const monitor = observeProcesses();
	const metrics = {
		edit: [] as number[],
		firstDelta: [] as number[],
		releaseToCommit: [] as number[],
		preview: [] as number[],
		reopen: [] as number[],
	};
	const workingSets: number[] = [];
	const wal: number[] = [];
	const db: number[] = [];
	function start() {
		const project = createManagedDesktopProject({
			entries,
			directory,
			model,
			workerCount: 2,
			executionMode: "sandbox",
			useProxy: false,
			scope: { cwd, family: "seed", subject: "pi-square", agentId: "coding-agent", revision: "v1" },
			leases: new Map([["seed", lease.signal]]),
			interactiveTextFamilies: new Set(["seed"]),
			desktopText: { projectFamilies: true, verify: () => lease.signal.throwIfAborted() },
			resolveCredential: async () => "isolated",
		});
		return new DesktopRuntimeHost({
			durable: { ...project, creationPaused: pause.signal },
			decoratePromptRequest: async (_, request) => request,
			sessionBackend: {
				async createAssembly() {
					throw new Error("Unexpected Kernel route");
				},
			},
		});
	}
	let runtime = start();
	const config = { cwd, executionMode: "sandbox" as const };
	try {
		const sessions = await Promise.all(
			Array.from({ length: width }, async (_, index) => {
				const selected = await runtime.selectManagedDesktopSession(cwd)!();
				try {
					const { sessionId: id } = await runtime.createSession({ ...config, sessionId: selected.id });
					const path = runtime.getSessionPath(id);
					if (!path) throw new Error("Missing managed path");
					return { id, path, tag: `family-${index}:` };
				} finally {
					selected.release?.();
				}
			}),
		);
		expect(new Set(sessions.map(({ path }) => path)).size).toBe(width);
		for (let turn = 0; turn < seedTurns; turn++) {
			await Promise.all(
				sessions.map(async ({ id, tag }) => {
					const text = `${tag}seed-${turn}:`.padEnd(512, "x");
					expect((await runtime.prompt(id, { messageId: `seed-${turn}`, text })).status).toBe("completed");
				}),
			);
		}
		for (let round = 0; round < cycles; round++) {
			const first = calls.length + 1;
			const pending = await Promise.all(
				sessions.map(async ({ id, tag, path }, i) => {
					const history = runtime.getFullHistory(id).filter((entry) => entry.type === "message");
					expect(history).toHaveLength(2 * seedTurns);
					const row = history.at(-2);
					if (row?.type !== "message" || !row.entryId) throw new Error("Missing edit target");
					const start = performance.now();
					const old = await runtime.navigateForEdit(id, row.entryId);
					metrics.edit.push(performance.now() - start);
					expect(old.text.startsWith(tag)).toBe(true);
					const request = { messageId: `edit-${round}`, text: `${tag}revision-${round}` };
					partial.set(first + i, () => {
						throw new Error("Missing pending response");
					});
					return { id, tag, path, request, previous: old.text, entry: row.entryId };
				}),
			);
			// 每个流都已到达首个增量才停发，逆序放行终帧；不使用计时器推断请求已发。
			const running = pending.map(({ id, request }) => {
				const start = performance.now();
				const delta = new Promise<void>((resolve) => {
					const off = runtime.subscribe(id, (event) => {
						if (event.channel !== "assistant" || event.type !== "text_delta") return;
						metrics.firstDelta.push(performance.now() - start);
						resolve();
						off();
					});
				});
				const finished = runtime.prompt(id, request).then((result) => ({ result, at: performance.now() }));
				return { finished, ready: Promise.race([delta, finished]) };
			});
			await Promise.all(running.map((job) => job.ready));
			expect(pending.every(({ id }) => runtime.getActiveTurnId(id))).toBe(true);
			pause.abort();
			await expect(runtime.createSession(config)).rejects.toThrow("managedCreationPaused");
			const release = performance.now();
			for (let i = width - 1; i >= 0; i--) partial.get(first + i)!();
			const saved = await Promise.all(
				running.map(async ({ finished }, i) => {
					const { result, at } = await finished;
					metrics.releaseToCommit.push(at - release);
					expect(result.status).toBe("completed");
					const item = pending[i];
					const requestIndex = calls.findIndex((body) => body.includes(item.request.text));
					expect(requestIndex).toBeGreaterThanOrEqual(first - 1);
					expect(calls[requestIndex]).not.toContain(item.previous);
					for (const { tag } of sessions) if (tag !== item.tag) expect(calls[requestIndex]).not.toContain(tag);
					const history = runtime.getFullHistory(item.id);
					expect(history.filter((entry) => entry.type === "message").at(-1)).toMatchObject({
						message: { content: [{ text: `result-${requestIndex + 1}` }] },
					});
					return { ...item, history, turnId: result.turnId };
				}),
			);
			await expect(runtime.forkSession(saved[0].id, saved[0].entry)).rejects.toThrow("managedCreationPaused");
			expect(calls).toHaveLength(width * (seedTurns + round + 1));
			const live = monitor.children.filter((child) => child.exitCode === null);
			expect(live).toHaveLength(3);
			const bytes = await workingSet(live);
			if (bytes !== undefined) workingSets.push(bytes);
			for (const { path } of sessions) wal.push((await stat(`${path}-wal`)).size);
			await runtime.close();
			expect(live.map((child) => child.exitCode)).toEqual([0, 0, 0]);
			runtime = start();
			await Promise.all(
				saved.map(async ({ path, history }) => {
					db.push((await stat(path)).size);
					const start = performance.now();
					const preview = await runtime.readDesktopHistoryTail(path, 40);
					metrics.preview.push(performance.now() - start);
					expect(preview).toEqual(history.slice(-40));
				}),
			);
			// 查权与领取写者会使并行目录快照失效。逐一交锁，再并发重提原请求。
			for (const { id, path, history } of saved) {
				const start = performance.now();
				const session = await runtime.createSession({ ...config, sessionPath: path });
				metrics.reopen.push(performance.now() - start);
				expect(session.sessionId).toBe(id);
				expect(runtime.getFullHistory(id)).toEqual(history);
			}
			await Promise.all(
				saved.map(async ({ id, request, turnId }) => {
					expect((await runtime.prompt(id, request)).turnId).toBe(turnId);
				}),
			);
			expect(calls).toHaveLength(width * (seedTurns + round + 1));
		}
		await runtime.close();
		expect(monitor.children).toHaveLength((cycles + 1) * 3);
		expect(monitor.children.every((child) => child.exitCode === 0)).toBe(true);
		expect(monitor.threads).toMatchObject({ active: 0, peak: 1 });
		console.info(
			"[pi-square-history-concurrency]",
			JSON.stringify({
				platform: process.platform,
				arch: process.arch,
				version: release(),
				node: process.version,
				cpu: cpus()[0].model,
				cores: cpus().length,
				memoryBytes: totalmem(),
				width,
				cycles,
				seedTurns,
				calls: calls.length,
				children: monitor.children.length,
				threads: monitor.threads,
				ms: Object.fromEntries(Object.entries(metrics).map(([key, values]) => [key, quantiles(values)])),
				mainBytes: quantiles(db),
				walBytes: quantiles(wal),
				workingSetBytes: workingSets,
				controllerMaxRssKiB: process.resourceUsage().maxRSS,
			}),
		);
	} finally {
		monitor.dispose();
		await runtime.close();
	}
}, 240_000);
