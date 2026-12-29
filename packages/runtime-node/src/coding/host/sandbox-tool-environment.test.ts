import type * as fs from "node:fs";
import { Writable } from "node:stream";
import type { RuntimeToolResult } from "@pi-square/runtime-core/kernel";
import type { ForegroundCommandOperations } from "@pi-square/runtime-tools";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { NodeSandboxHostOptions } from "../../sandbox/index.js";
import { createNodeCommandSession } from "../shared/command-session.js";
import { DEFAULT_MAX_BYTES } from "../shared/truncation.js";
import { createNodeSandboxCodingToolEnvironment } from "./sandbox-tool-environment.js";

// 仅替换平台执行和日志文件边界，不启动 Shell 或沙盒程序。
const logs = new Map<string, string>();
vi.mock("node:fs", async (load) => ({
	...(await load<typeof fs>()),
	createWriteStream(path: string) {
		logs.set(path, "");
		return new Writable({
			write(chunk, _encoding, done) {
				logs.set(path, logs.get(path) + chunk.toString());
				done();
			},
		});
	},
}));
const operations: ForegroundCommandOperations = {
	async exec(command, _cwd, { onData, beforeSpawn }) {
		beforeSpawn?.();
		const count = command === "ordinary" ? DEFAULT_MAX_BYTES / 2 : DEFAULT_MAX_BYTES;
		onData(Buffer.from(command === "lines" ? "row\n".repeat(2001) : `首部${"文".repeat(count)}`));
		onData(Buffer.from("尾部"));
		if (command === "abort") throw new Error("aborted");
		return { exitCode: command === "fail" ? 7 : 0 };
	},
};
vi.mock("../../sandbox/index.js", () => ({
	createNodeSandboxHost: (options: NodeSandboxHostOptions) => ({
		platform: "win32",
		isolatedWindowsCommand: options.isolatedWindowsCommand,
		commandOperations: operations,
		collectShellWritePermissionRequests: () => [],
	}),
}));
beforeEach(() => {
	logs.clear();
});

function run(command: string, isolatedWindowsCommand?: true) {
	const cwd = process.cwd();
	const commandSession = createNodeCommandSession({ cwd, sessionId: "test", enableBackgroundTasks: false });
	onTestFinished(() => commandSession.dispose());
	const environment = createNodeSandboxCodingToolEnvironment({
		cwd,
		platform: "win32",
		isolatedWindowsCommand,
		commandSession,
		editPathPolicy: { getRejectionReason: () => "disabled" },
		writePathPolicy: { getRejectionReason: () => "disabled" },
	})!;
	const updates: RuntimeToolResult[] = [];
	const permit = environment.hostServices.prepareCommand!(command);
	const result = permit.run(
		() =>
			environment.command.tool.execute({
				sessionId: "test",
				turnId: "turn",
				toolCallId: "call",
				input: { command, timeout: 12 },
				signal: new AbortController().signal,
				onUpdate: (update) => updates.push(update),
			}),
		() => true,
	);
	return { result, updates };
}

it("隔离命令只保留有界的 UTF-8 尾部，进度和结果都不公开日志路径", async () => {
	const { result, updates } = run("large", true);
	const completed = await result;
	expect(logs.size).toBe(0);
	expect(updates.length).toBeGreaterThan(0);
	expect(completed.content[0]).toMatchObject({ text: expect.stringContaining("文尾部") });
	for (const response of [...updates, completed]) {
		const block = response.content[0];
		if (block.type !== "text") throw new Error("Expected text output");
		expect(Buffer.byteLength(block.text)).toBeLessThan(DEFAULT_MAX_BYTES + 256);
		expect(response.details).toMatchObject({ truncation: { truncated: true, truncatedBy: "bytes" } });
		expect(response.details).not.toHaveProperty("fullOutputPath");
		expect(JSON.stringify(response)).not.toMatch(/Full output:|fullOutputPath|首部/);
	}
});

it("隔离命令按行截断时不提示不存在的日志", async () => {
	const result = await run("lines", true).result;
	expect(result.content[0]).toMatchObject({ text: expect.stringContaining("Showing lines") });
	expect(JSON.stringify(result)).not.toContain("Full output:");
});

it.each(["fail", "abort"])("隔离命令 %s 仍保留退出语义且不落盘", async (command) => {
	const error = await run(command, true).result.catch((cause: unknown) => cause);
	if (!(error instanceof Error)) throw new Error("Expected command failure");
	expect(logs.size).toBe(0);
	expect(error.message).toContain(command === "fail" ? "Command exited with code 7" : "Command aborted");
	expect(error.message).toContain("文尾部");
	expect(error.message).not.toContain("Full output:");
	expect(Buffer.byteLength(error.message)).toBeLessThan(DEFAULT_MAX_BYTES + 256);
});

it("普通命令仍可从截断提示和结果属性定位完整日志", async () => {
	const result = await run("ordinary").result;
	const [path] = logs.keys();
	expect(logs.get(path)).toBe(`首部${"文".repeat(DEFAULT_MAX_BYTES / 2)}尾部`);
	expect(result.details).toMatchObject({ fullOutputPath: path });
	expect(result.content[0]).toMatchObject({ text: expect.stringContaining(`Full output: ${path}`) });
});
