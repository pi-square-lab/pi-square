import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFile, mkdtemp, readFile, rm, stat, statfs, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { RuntimeHost, type RuntimeTurnPromptOutcome } from "@pi-square/runtime-core";
import { createDurableProcesses } from "@pi-square/runtime-node/durable";
import { processEntry, scopeFor } from "./process-entry.js";

type Mode = "fixed" | "growing";
interface Resources {
	priv: number;
	handles: number;
}
interface Round {
	r: number;
	n: number;
	pids: number[];
	calls: number;
	db: number;
	attach: number[];
	prompt: number[];
}

function nearest(values: number[], p: number) {
	return [...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1];
}

// 保留基线窗口：跳过含预热的首小时，第 180 圈检查 [60,120) 和 [120,180)。
export function checkEnduranceSample(rows: readonly Resources[]) {
	const r = rows.length - 1;
	assert.ok(rows[r].priv <= 1.5 * 1024 ** 3, "Private memory budget exceeded");
	if (r > 30) assert.ok(rows[r].handles - rows[30].handles <= 16, "Process handles budget exceeded");
	if (r < 180 || r % 60) return;
	const median = (end: number) =>
		nearest(
			rows.slice(end - 60, end).map((row) => row.priv),
			0.5,
		);
	const growth = (median(r) - median(r - 60)) / 1024 ** 2;
	assert.ok(growth <= 32, `Private memory growth ${growth} MiB/h exceeds 32`);
	return growth;
}

export async function runEnduranceWorkload(
	mode: Mode,
	width: number,
	rounds: number,
	observe: (round: Round) => Promise<void>,
) {
	const cwd = await mkdtemp(join(import.meta.dirname, ".process-"));
	const scope = scopeFor(cwd);
	const entry = { entry: processEntry, args: () => [cwd] };
	const group = createDurableProcesses({
		scope,
		host: entry,
		worker: entry,
		resolveScope: (family) => ({ ...scope, family }),
	});
	const runtime = new RuntimeHost({ sessionBackend: group.backend });
	const paths = new Map<string, string>();
	const receipts = new Map<string, RuntimeTurnPromptOutcome>();
	let n = 0;
	try {
		await group.start();
		const children = [group.current("host")!.child, group.current("worker")!.child];
		const pids = [process.pid, ...children.map((child) => child.pid!)];
		try {
			for (let r = 0; r < rounds; r++) {
				const turn = mode === "fixed" ? 0 : r;
				const attach = [],
					prompt = [];
				for (let i = 0; i < width; i++) {
					const sessionId = `shared-${i}`;
					const start = performance.now();
					const session = await runtime.createConversation({
						sessionId,
						cwd,
						executionMode: "sandbox",
						sessionPath: paths.get(sessionId),
					});
					attach.push(performance.now() - start);
					try {
						assert.ok(session.sessionPath);
						if (r) assert.equal(session.sessionPath, paths.get(sessionId));
						else paths.set(sessionId, session.sessionPath);
						const text = `warm-${i}-r${turn}`;
						const sent = performance.now();
						const receipt = await session.prompt({ text, messageId: `stable-${i}-${turn}` });
						prompt.push(performance.now() - sent);
						assert.equal(receipt.status, "completed");
						if (!r) receipts.set(sessionId, receipt);
						else if (!turn) assert.deepEqual(receipt, receipts.get(sessionId));
						const history = session.readHistory();
						assert.equal(history.length, 2 * (turn + 1));
						assert.ok(JSON.stringify(history.at(-2)).includes(text));
						assert.ok(JSON.stringify(history[0]).includes(`warm-${i}-r0`));
					} finally {
						await session.dispose();
					}
					assert.equal(group.activeFamilies().length, 0);
					n++;
				}
				const calls = (await readFile(join(cwd, "calls"), "utf8")).trim().split("\n").length;
				assert.equal(calls, mode === "fixed" ? width : n);
				let db = 0;
				for (const path of paths.values()) db += (await stat(path)).size;
				await observe({ r, n, pids, calls, db, attach, prompt });
			}
		} finally {
			try {
				await runtime.close();
			} finally {
				await group.close();
			}
		}
		const exit = children.map((child) => child.exitCode);
		assert.deepEqual(exit, [0, 0]);
		return { n, exit };
	} finally {
		await group.close();
		await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
	}
}

export function windowsResources(pids: number[]) {
	assert.equal(process.platform, "win32");
	assert.ok(
		pids.length === 3 && new Set(pids).size === 3 && pids.every((pid) => Number.isSafeInteger(pid) && pid > 0),
	);
	const command = `Get-Process -Id ${pids.join(",")} -ErrorAction Stop | Select-Object Id,Handles,WorkingSet64,PrivateMemorySize64 | ConvertTo-Json -Compress`;
	const data: unknown = JSON.parse(
		execFileSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", command], {
			encoding: "utf8",
			timeout: 20000,
		}),
	);
	assert.ok(Array.isArray(data) && data.length === 3);
	const metrics = (key: string) =>
		pids.map((pid) => {
			const row: unknown = data.find(
				(entry: unknown) => entry && typeof entry === "object" && "Id" in entry && entry.Id === pid,
			);
			assert.ok(row && typeof row === "object");
			const value: unknown = Reflect.get(row, key);
			assert.ok(typeof value === "number" && Number.isSafeInteger(value) && value > 0);
			return value;
		});
	const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
	const privateByRole = metrics("PrivateMemorySize64");
	return {
		privateByRole,
		priv: sum(privateByRole),
		handles: sum(metrics("Handles")),
		rss: sum(metrics("WorkingSet64")),
	};
}

async function requireSpace() {
	const { bavail, bsize } = await statfs(import.meta.dirname);
	assert.ok(bavail * bsize > 16 * 1024 ** 3, "Insufficient disk headroom");
}

if (import.meta.main) {
	const [, , mode, output] = process.argv;
	assert.equal(process.platform, "win32");
	assert.ok(process.argv.length === 4 && (mode === "fixed" || mode === "growing"));
	await requireSpace();
	await writeFile(output, "", { flag: "wx" });
	const start = performance.now();
	const rows: Resources[] = [];
	const dist = (values: number[]) => [0.5, 0.95, 1].map((p) => Number(nearest(values, p).toFixed(2)));
	const result = await runEnduranceWorkload(mode, 100, 481, async ({ pids, attach, prompt, ...round }) => {
		const metrics = windowsResources(pids);
		const seconds = Math.round((performance.now() - start) / 1000);
		const row = { mode, ...round, ...metrics, seconds, attach: dist(attach), prompt: dist(prompt) };
		rows.push(row);
		await appendFile(output, `${JSON.stringify(row)}\n`);
		const growth = checkEnduranceSample(rows);
		if (row.r % 60 === 0) console.log({ ...row, growth });
		if (row.r === 480) return;
		const remaining = start + (row.r + 1) * 60000 - performance.now();
		assert.ok(remaining > 0, "Missed one-minute workload deadline");
		await delay(Math.ceil(remaining));
		await requireSpace();
	});
	const seconds = (performance.now() - start) / 1000;
	assert.ok(seconds >= 28800 && rows.length === 481 && result.n === 48100);
	await appendFile(output, `${JSON.stringify({ mode, seconds, ...result })}\n`);
}
