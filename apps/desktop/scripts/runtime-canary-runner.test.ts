import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { startKnowledgeScan } from "./runtime-canary-runner.js";

const boundary = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", async (load) => ({ ...(await load<object>()), spawn: boundary.spawn }));

afterEach(() => {
	vi.unstubAllGlobals();
	boundary.spawn.mockReset();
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
	child.stdout.end(response);
	child.stderr.end();
	child.emit("exit", code, null);
	await expect(operation).resolves.toEqual({ code, stdout: response, stderr: "" });
	expect(sent).toEqual([["synthetic-cli", "action", "run", "knowledge.manage", '{"operation":"scan-now"}']]);
});
