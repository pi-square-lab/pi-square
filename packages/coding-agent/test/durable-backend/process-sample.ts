import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { RuntimeHost } from "@pi-square/runtime-core";
import { createDurableProcesses } from "@pi-square/runtime-node/durable";
import { readDurableHistory } from "@pi-square/runtime-pi-durable";
import { processEntry, scopeFor } from "./process-entry.js";

export async function sampleProcesses() {
	const cwd = await mkdtemp(join(import.meta.dirname, ".process-"));
	const scope = scopeFor(cwd);
	const entry = { entry: processEntry, args: () => [cwd] };
	const group = createDurableProcesses({ host: entry, worker: entry, scope });
	const runtime = new RuntimeHost({ sessionBackend: group.backend });
	const config = { sessionId: scope.family, cwd, executionMode: "sandbox" as const };
	try {
		await group.start();
		const session = await runtime.createConversation(config);
		const readyMs = performance.now();
		const path = session.sessionPath!;
		const initial = (await stat(path)).size;
		let firstDeltaMs: number | undefined;
		let cancelling = false;
		let ready!: () => void;
		const partial = new Promise<void>((resolve) => {
			ready = resolve;
		});
		const start = performance.now();
		session.subscribe((event) => {
			if (event.channel !== "assistant" || event.type !== "text_delta" || !event.delta) return;
			firstDeltaMs ??= performance.now() - start;
			if (cancelling) ready();
		});
		for (let index = 0; index < 10; index++)
			assert.equal((await session.prompt(`sample-turn-${index}`)).status, "completed");
		assert.ok(firstDeltaMs !== undefined);
		cancelling = true;
		const pending = session.prompt("sample-turn-cancel");
		let timer: NodeJS.Timeout | undefined;
		try {
			await Promise.race([
				partial,
				pending.then(() => assert.fail("Expected an active model")),
				new Promise<never>((_, reject) => {
					timer = setTimeout(() => reject(new Error("Missing partial output")), 5000);
				}),
			]);
		} finally {
			clearTimeout(timer);
		}
		const cancel = performance.now();
		await session.abort();
		assert.equal((await pending).status, "cancelled");
		const cancelMs = performance.now() - cancel;
		const walBytes = await stat(`${path}-wal`).then(
			(info) => info.size,
			(error: NodeJS.ErrnoException) => {
				if (error.code === "ENOENT") return 0;
				throw error;
			},
		);
		await session.dispose();
		const growthBytes = (await stat(path)).size - initial;
		const read = performance.now();
		const history = await readDurableHistory(join(cwd, "sessions"), scope.family, path);
		const historyMs = performance.now() - read;
		const recovery = performance.now();
		await group.restart("worker");
		const reopened = await runtime.createConversation({ ...config, sessionPath: path });
		const view = runtime.attach(scope.family, () => undefined);
		const recoveryMs = performance.now() - recovery;
		view.unsubscribe();
		assert.equal(history.filter((row) => row.type === "message" && row.message.role === "user").length, 11);
		assert.deepEqual(view.history, JSON.parse(JSON.stringify(history)));
		assert.equal(reopened.sessionPath, path);
		await assert.rejects(async () => session.abort(), { code: "SESSION_NOT_FOUND" });
		const calls = (await readFile(join(cwd, "calls"), "utf8")).trim().split("\n").length;
		assert.equal(calls, 11);
		return { readyMs, firstDeltaMs, cancelMs, historyMs, recoveryMs, growthBytes, walBytes, calls };
	} finally {
		try {
			await runtime.close();
		} finally {
			try {
				await group.close();
			} finally {
				await rm(cwd, { recursive: true, force: true });
			}
		}
	}
}

/** 在同一组进程中度量已预热的会话装配；采集器只接收本次进程 ID，不计入单次耗时。 */
export async function sampleWarmSessions(observe: (pids: number[], completed: number) => void) {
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
	const timings: number[] = [];
	try {
		await group.start();
		const children = [group.current("host")!.child, group.current("worker")!.child];
		const pids = [process.pid, ...children.map((c) => c.pid!)];
		try {
			for (let i = 0; i < 100; i++) {
				if (i % 20 === 0) observe(pids, i);
				const start = performance.now();
				const s = await runtime.createConversation({ sessionId: `shared-${i}`, cwd, executionMode: "sandbox" });
				timings.push(performance.now() - start);
				assert.equal((await s.prompt(`warm-${i}`)).status, "completed");
				assert.equal(s.readHistory().length, 2);
				await s.dispose();
				assert.equal(group.activeFamilies().length, 0);
			}
			observe(pids, 100);
			assert.equal((await readFile(join(cwd, "calls"), "utf8")).trim().split("\n").length, 100);
			return timings.sort((a, b) => a - b);
		} finally {
			try {
				await runtime.close();
			} finally {
				await group.close();
			}
			for (const child of children) assert.equal(child.exitCode, 0);
		}
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
}
