import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runAgentRuntimeCli } from "../src/agent-runtime-selection.js";
import { createCliCodingAgentBootstrap } from "../src/coding-agent-bootstrap.js";
import { prepareRpcRuntimeHost } from "../src/rpc/runtime-host/runtime-host.js";
import { createAgentRpcFixture } from "./support/agent-rpc-test-process.js";
import { useCliHome } from "./support/cli-home.js";

// Vitest 的 stdin 并非交互终端，明确模拟无管道输入，避免等待测试进程退出。
vi.mock("../src/piped-stdin.js", () => ({ readPipedStdin: async () => undefined }));
const exitCode = process.exitCode;
beforeEach(() => {
	vi.stubEnv("PI_OFFLINE", "1");
	vi.stubEnv("PI_SKIP_VERSION_CHECK", "1");
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	process.exitCode = exitCode;
});

it.each(["rpc", "json"])("%s 在检查 Worker 前拒绝旧路径，不读取旧头或推断版本", async (mode) => {
	const fixture = await createAgentRpcFixture();
	try {
		useCliHome(fixture.root);
		const path = join(fixture.conversationDir, "legacy.jsonl");
		await writeFile(path, JSON.stringify({ type: "session", version: 999, cwd: "not-authorized" }));
		const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
		const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
		await runAgentRuntimeCli(
			[
				"--mode",
				mode,
				"--provider",
				"test",
				"--model",
				"test-model",
				"--session-dir",
				fixture.conversationDir,
				"--session",
				path,
				...(mode === "rpc" ? [] : ["hello"]),
			],
			{ durableEntries: join(fixture.root, "missing-worker") },
		);
		expect(process.exitCode).toBe(2);
		if (mode === "rpc") {
			expect(stdout).toHaveBeenCalledOnce();
			expect(JSON.parse(String(stdout.mock.calls[0]?.[0]))).toEqual({
				type: "response",
				command: "startup",
				success: false,
				errorCode: "session_incompatible",
				phase: "startup",
				recoverability: "user_action",
				error: "Session does not belong to the authorized Durable directory",
				sessionPath: path,
			});
			expect(stderr).not.toHaveBeenCalled();
		} else {
			expect(stdout).not.toHaveBeenCalled();
			expect(stderr).toHaveBeenCalledOnce();
			expect(String(stderr.mock.calls[0]?.[0])).toContain(`errorCode=session_incompatible session=${path}`);
			expect(String(stderr.mock.calls[0]?.[0])).not.toMatch(/sourceVersion|issue=|not-authorized/);
		}
		expect(await readdir(fixture.conversationDir)).toEqual(["legacy.jsonl"]);
	} finally {
		await fixture.dispose();
	}
});

it.each(["sessionCatalog", "ownership", "htmlExporter", "createPluginRuntime"])(
	"未类型化的宿主不能注入已移除的 %s",
	async (option) => {
		const fixture = await createAgentRpcFixture();
		try {
			useCliHome(fixture.root);
			const args = ["--mode", "rpc", "--provider", "test", "--model", "test-model"];
			const overrides = { durableEntries: join(fixture.root, "missing-worker"), [option]: {} };
			await expect(runAgentRuntimeCli(args, overrides)).rejects.toThrow("Unsupported CLI override");
			const bootstrap = await createCliCodingAgentBootstrap({
				args,
				cwd: fixture.workspace,
			});
			await expect(
				prepareRpcRuntimeHost({
					bootstrap,
					conversationDir: fixture.conversationDir,
					...overrides,
				}),
			).rejects.toThrow("Unsupported CLI override");
			expect(await readdir(fixture.conversationDir)).toEqual([]);
		} finally {
			await fixture.dispose();
		}
	},
);
