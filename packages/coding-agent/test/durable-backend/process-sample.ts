import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { RuntimeHost } from "@tengen/runtime-core";
import { createDurableProcesses } from "@tengen/runtime-node/durable";
import { readDurableHistory } from "@tengen/runtime-pi-durable";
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
		return { readyMs, firstDeltaMs, cancelMs, historyMs, recoveryMs, growthBytes, calls };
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
