import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { startKnowledgeScan, waitForPendingKnowledge } from "./runtime-canary-runner.js";

const boundary = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", async (load) => ({ ...(await load<object>()), spawn: boundary.spawn }));

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	boundary.spawn.mockReset();
});

it("知识操作员在第 31 秒批准仍可观察派发，提前拒绝不能作为待中止证据", async () => {
	vi.useFakeTimers();
	let dispatched = false;
	const pending = waitForPendingKnowledge(new Promise<never>(() => {}), async () => dispatched);
	const outcome = pending.catch((error: Error) => error.message);
	await vi.advanceTimersByTimeAsync(31_000);
	dispatched = true;
	await vi.advanceTimersByTimeAsync(100);
	expect(await outcome).toBeUndefined();
	const refused = waitForPendingKnowledge(Promise.resolve({ code: 4, stdout: "", stderr: "" }), async () => false);
	const failed = expect(refused).rejects.toThrow(/exited early/);
	await vi.advanceTimersByTimeAsync(100);
	await failed;
});

it.each([0, 4])("交给操作员确认一次知识扫描，不通过 CDP 代点，保留退出码 %i", async (code) => {
	const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
	const sent: string[][] = [];
	boundary.spawn.mockImplementation((command: string, args: string[]) => {
		sent.push([command, ...args]);
		return child;
	});
	vi.stubGlobal("fetch", async () => { throw new Error("Unexpected renderer access for approval"); });
	const runtimeCanary = { installedCliPath: "synthetic-cli", workspace: "workspace", piSquareHome: "fixture" };
	const operation = startKnowledgeScan(runtimeCanary, "endpoint");
	const response = JSON.stringify({ ok: code === 0 });
	child.stdout.write(response.slice(0, -1));
	child.emit("exit", code, null);
	child.stdout.end(response.slice(-1));
	child.stderr.end();
	child.emit("close", code, null);
	await expect(operation).resolves.toEqual({ code, stdout: response, stderr: "" });
	expect(sent).toEqual([["synthetic-cli", "action", "run", "knowledge.manage", '{"operation":"scan-now"}']]);
});
