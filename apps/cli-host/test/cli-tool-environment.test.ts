import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SettingsRuntime } from "@pi-square/coding-agent/settings";
import * as coding from "@pi-square/runtime-node/coding";
import { expect, it, onTestFinished, vi } from "vitest";
import { resolveCliSessionReadOnlyRoots } from "../src/rpc/cli-session-artifacts.js";
import {
	createCliCodingAgentSessionExecutionEnvironmentFactory,
	createCliCodingAgentToolEnvironmentFactory,
} from "../src/rpc/runtime-host/cli-tool-environment.js";

import { useCliHome } from "./support/cli-home.js";

async function isolatedHost() {
	const root = await mkdtemp(join(import.meta.dirname, ".cli-read-"));
	const { agentDir } = useCliHome(root);
	onTestFinished(async () => {
		vi.unstubAllEnvs();
		await rm(root, { recursive: true, force: true });
	});
	const cwd = join(root, "project");
	await mkdir(cwd);
	await mkdir(agentDir);
	return { root, cwd, options: { agentDir, settings: SettingsRuntime.inMemory() } };
}

it("CLI full-access 允许跨目录读取，但拒绝跨会话冒用和释放后的旧工具", async () => {
	const { root, cwd, options } = await isolatedHost();
	await writeFile(join(root, "outside.txt"), "first\nsecond");
	const environment = await createCliCodingAgentSessionExecutionEnvironmentFactory(options)({
		cwd,
		scenario: "cli",
		sessionId: "trusted",
	});
	const read = environment.registrations.find(({ tool }) => tool.name === "read")?.tool;
	if (!read) throw new Error("Missing read tool");
	const execute = (sessionId: string) =>
		read.execute({
			sessionId,
			turnId: "turn",
			toolCallId: "read",
			signal: new AbortController().signal,
			input: { path: "../outside.txt", offset: 2 },
		});
	try {
		expect((await execute("trusted")).content).toEqual([{ type: "text", text: "2:second" }]);
		await expect(execute("other")).rejects.toMatchObject({ details: { code: "read_permission_denied" } });
	} finally {
		await environment.dispose();
	}
	await expect(execute("trusted")).rejects.toMatchObject({ details: { code: "read_permission_denied" } });
});

// 这里验证的是文件根归属，不启动平台沙箱；独立的后台命令仍通过真实会话服务执行。
function rejectSandboxCommands() {
	const attempts: string[] = [];
	const create = coding.createNodeSandboxCodingToolEnvironment;
	const boundary = vi.spyOn(coding, "createNodeSandboxCodingToolEnvironment").mockImplementation((input) =>
		create({
			...input,
			get sessionReadOnlyRoots() {
				return input.sessionReadOnlyRoots;
			},
			commandOperations: {
				async exec(command) {
					attempts.push(command);
					throw new Error("Commands are never permitted in the read-only fixture");
				},
			},
		}),
	);
	onTestFinished(() => {
		boundary.mockRestore();
	});
	return attempts;
}

it("只读产物权限随会话续接切换，不依赖命令宿主或触发命令", async () => {
	const { cwd, options } = await isolatedHost();
	const attempts = rejectSandboxCommands();
	let current = "first";
	const environment = await createCliCodingAgentSessionExecutionEnvironmentFactory(options)({
		cwd,
		scenario: "cli",
		sessionId: current,
		readSessionId: () => current,
	});
	try {
		const host = environment.sandbox.createToolSet({})?.hostServices;
		const access = (id: string) =>
			resolveCliSessionReadOnlyRoots(options.agentDir, id).map((root) =>
				host?.isSessionReadOnlyPath?.(join(root, "result.log")),
			);
		expect(access("first")).toEqual([true, true]);
		current = "second";
		expect(access("first")).toEqual([false, false]);
		expect(access("second")).toEqual([true, true]);
		expect(environment.backgroundService?.list()).toEqual([]);
	} finally {
		await environment.dispose();
	}
	expect(attempts).toEqual([]);
});

it("CLI 续接后原沙箱仅放行新会话的产物", async () => {
	const attempts = rejectSandboxCommands();
	const { cwd, options } = await isolatedHost();
	let current = "first";
	const environment = await createCliCodingAgentSessionExecutionEnvironmentFactory(options)({
		cwd,
		scenario: "cli",
		sessionId: current,
		readSessionId: () => current,
	});
	onTestFinished(async () => {
		await environment.dispose();
	});
	const host = environment.sandbox.createToolSet({})?.hostServices;
	const access = (id: string) =>
		resolveCliSessionReadOnlyRoots(options.agentDir, id).map((root) =>
			host?.isSessionReadOnlyPath?.(join(root, "result.log")),
		);
	expect(access("first")).toEqual([true, true]);
	current = "second";
	expect(access("first")).toEqual([false, false]);
	expect(access("second")).toEqual([true, true]);
	const service = environment.backgroundService;
	if (!service) throw new Error("Missing background service");
	expect(() => service.spawn({ command: "echo continued", cwd, env: {} })).toThrow(/denied/);
	const command = environment.registrations.find(({ tool }) => ["shell", "bash"].includes(tool.name))?.tool;
	if (!command) throw new Error("Missing command");
	const launch = (sessionId: string) =>
		command.execute({
			sessionId,
			turnId: "turn",
			toolCallId: "cmd",
			input: { command: "echo continued", run_in_background: true },
			signal: new AbortController().signal,
		});
	await expect(launch("other")).rejects.toMatchObject({ details: { code: "command_permission_denied" } });
	expect((await launch(current)).details).toMatchObject({ backgroundTaskId: "b1" });
	const [task] = service.list();
	const finished = await service.wait(task.id, { maxMs: 10_000 });
	expect(finished.snapshot.status).toBe("completed");
	expect(host?.isSessionReadOnlyPath?.(task.outputFile)).toBe(true);
	expect(service.readOutput(task.id, { fromStart: true, advanceCursor: false })).toContain("continued");
	expect(attempts).toEqual([]);
});

it("CLI 不允许把 SSH 工作区解释为本地目录", async () => {
	const { options } = await isolatedHost();
	const context = { cwd: "ssh://host-id/work", sessionId: "trusted", scenario: "cli" } as const;
	for (const create of [
		createCliCodingAgentToolEnvironmentFactory(options),
		createCliCodingAgentSessionExecutionEnvironmentFactory(options),
	]) {
		await expect(
			(async () => {
				const result = await create(context);
				await result.dispose();
			})(),
		).rejects.toThrow(/SSH/);
	}
});
