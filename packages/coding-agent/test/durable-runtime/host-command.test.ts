import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createNodeCommandSession, createNodeSandboxCodingToolEnvironment } from "@pi-square/runtime-node/coding";
import { clearSessionGrants, listSessionGrants } from "@pi-square/runtime-node/sandbox";
import { Type } from "@sinclair/typebox";
import { expect, it, onTestFinished, vi } from "vitest";
import { createCodingAgentSandboxTools } from "../../src/execution/sandbox/tool-registrations.js";
import {
	type CodingAgentSandboxCommandOptions,
	createCodingAgentNodeSessionExecutionEnvironment,
	prepareCodingAgentSandboxCommand,
} from "../../src/host/tool-environment/node/index.js";
import { assistant, createBaselineSession } from "./baseline-session.js";

async function foreground() {
	const root = resolve(import.meta.dirname, "../../../../.tmp/pi-square/command");
	await mkdir(root, { recursive: true });
	const cwd = await realpath(await mkdtemp(join(root, "workspace-")));
	onTestFinished(() => rm(cwd, { recursive: true, force: true }));
	const sessionId = "managed-foreground";
	const session = createNodeCommandSession({ cwd, sessionId, enableBackgroundTasks: false });
	onTestFinished(() => session.dispose());
	const started: string[] = [];
	const approval = new AbortController();
	const hooks = { beforeSpawn: () => {}, started: () => {}, allowed: true, approved: true };
	const toolSet = createNodeSandboxCodingToolEnvironment({
		cwd,
		platform: "linux",
		commandSession: session,
		resolveShell: () => ({ executable: "/bin/bash", args: ["-c"], commandPrefix: "set -e" }),
		environment: () => ({}),
		commandOperations: {
			async exec(command, directory, options) {
				hooks.beforeSpawn();
				options.beforeSpawn?.();
				started.push(command);
				hooks.started();
				options.signal?.throwIfAborted();
				expect(directory).toBe(cwd);
				expect(options.timeout).toBe(10);
				expect(options.env).toEqual({});
				options.onData(Buffer.from("isolated"));
				return { exitCode: 0 };
			},
		},
		editPathPolicy: { getRejectionReason: () => undefined },
		writePathPolicy: { getRejectionReason: () => undefined },
	});
	if (!toolSet) throw new Error("Missing sandbox");
	const prompts: Parameters<CodingAgentSandboxCommandOptions["approve"]>[0][] = [];
	const options = {
		cwd,
		sessionId,
		turnId: "turn",
		toolCallId: "call",
		command: "echo local",
		timeout: 10,
		toolSet,
		signal: approval.signal,
		async approve(request) {
			prompts.push(request);
			return hooks.approved;
		},
		revalidate: () => hooks.allowed,
	} satisfies CodingAgentSandboxCommandOptions;
	return { options, approval, hooks, started, prompts };
}

it("独立前台命令逐次确认实际命令与目录，许可只用一次，启动后不受审批时钟影响", async () => {
	const { options, approval, hooks, started, prompts } = await foreground();
	hooks.approved = false;
	expect(await prepareCodingAgentSandboxCommand(options)).toBeUndefined();
	hooks.approved = true;
	const permit = await prepareCodingAgentSandboxCommand({ ...options, toolCallId: "second" });
	if (!permit) throw new Error("Expected command permit");
	expect(prompts).toEqual(
		Array(2).fill({
			command: "set -e\necho local",
			cwd: options.cwd,
			platform: "linux",
			timeout: 10,
		}),
	);
	expect(started).toEqual([]);
	hooks.started = () => approval.abort();
	const signal = new AbortController().signal;
	await expect(permit.execute(signal)).resolves.toMatchObject({ content: [{ type: "text", text: "isolated" }] });
	await expect(permit.execute(signal)).rejects.toThrow();
	expect(started).toEqual(["set -e\necho local"]);
});

it("独立前台命令不接受外部写根、其他目录、后台执行或缺失平台许可", async () => {
	const { options, prompts, started } = await foreground();
	const { toolSet, cwd } = options;
	for (const input of [
		{ ...options, command: `echo no > "${join(cwd, "..", "outside").replaceAll("\\", "/")}"` },
		{ ...options, cwd: join(cwd, "..") },
		{ ...options, run_in_background: true },
		{ ...options, timeout: 46 },
		{ ...options, toolSet: { ...toolSet, hostServices: { ...toolSet.hostServices, prepareCommand: undefined } } },
	])
		expect(await prepareCodingAgentSandboxCommand(input)).toBeUndefined();
	expect(prompts).toEqual([]);
	expect(started).toEqual([]);
});

it("独立前台命令取消审批时，迟到的允许不会签发许可", async () => {
	const { options, approval, started } = await foreground();
	const request = prepareCodingAgentSandboxCommand(options);
	approval.abort();
	await expect(request).rejects.toBe(approval.signal.reason);
	expect(started).toEqual([]);
});

it.each(["revoked", "expired", "cancelled", "approval"])("独立前台命令实际启动前复核：%s", async (change) => {
	const { options, approval, hooks, started } = await foreground();
	const active = new AbortController();
	const clock = vi.spyOn(Date, "now");
	onTestFinished(() => {
		clock.mockRestore();
	});
	const permit = await prepareCodingAgentSandboxCommand(options);
	if (!permit) throw new Error("Expected command permit");
	hooks.beforeSpawn = () => {
		if (change === "revoked") hooks.allowed = false;
		if (change === "expired") clock.mockReturnValue(Date.now() + 121_000);
		if (change === "cancelled") active.abort();
		if (change === "approval") approval.abort();
	};
	await expect(permit.execute(active.signal)).rejects.toThrow();
	expect(started).toEqual([]);
});

it("没有远端执行器的 Node 兼容环境不得为 SSH 项目装配本机工具", () => {
	expect(() =>
		createCodingAgentNodeSessionExecutionEnvironment({
			cwd: "ssh://remote/repo",
			sessionId: "test",
			scenario: "cli",
		}),
	).toThrow(/SSH/);
});

it.each(["enabled", "disabled", "revoked"])("原会话命令启动与后台控制：%s", async (mode) => {
	const run = await createBaselineSession({
		session: { executionMode: "full-access", enableBackgroundTasks: mode !== "disabled" },
		responses: ["noted"],
	});
	onTestFinished(() => run.close());
	const tools = run.session.readAvailableTools();
	const command = tools.get("bash") ?? tools.get("shell");
	if (!command) throw new Error("Missing command");
	const request = { sessionId: run.sessionId, turnId: "t", toolCallId: "c", signal: new AbortController().signal };
	const started = command.execute({
		...request,
		input: {
			command: `node -e "console.log('ready');setTimeout(()=>{},20000)"`,
			run_in_background: true,
		},
	});
	if (mode === "disabled") {
		await expect(started).rejects.toThrow(/background/i);
		expect(tools.has("task_stop")).toBe(false);
		return;
	}
	expect((await started).details).toMatchObject({ backgroundTaskId: "b1" });
	const read = tools.get("task_output");
	const stop = tools.get("task_stop");
	if (!read || !stop) throw new Error("Missing task control");
	const control = { ...request, input: { task_id: "b1" } };
	await expect
		.poll(async () => (await read.execute({ ...control, input: { task_id: "b1", from_start: true } })).content, {
			timeout: 5000,
		})
		.toMatchObject([{ text: expect.stringContaining("ready") }]);
	expect((await read.execute(control)).details).toMatchObject({ status: "running" });
	if (mode === "revoked") run.registry.revoke(command.name, { reason: "withdrawn", auditId: "revoke-command" });
	else await stop.execute(control);
	await expect
		.poll(async () => (await read.execute(control)).details, { timeout: 4000 })
		.toMatchObject({ status: "killed" });
	await expect.poll(() => run.calls.length).toBe(1);
	expect(JSON.stringify(run.calls[0].context.messages)).toContain("<task-id>b1</task-id>");
});

it.each(["read", "shell", "bash", "task_stop", "task_output"])(
	"宿主不可用或撤销后插件不得以同名执行：%s",
	async (name) => {
		const calls: string[] = [];
		const run = await createBaselineSession({
			composition: {
				activation: { mode: "explicit", toolNames: [name] },
				createSessionExecutionEnvironment(context) {
					return {
						...createCodingAgentNodeSessionExecutionEnvironment(context),
						sandbox: { createToolSet: () => undefined },
					};
				},
			},
			session: {
				agentPlugins: {
					toolContributions: [
						{
							pluginId: "p",
							name,
							id: name,
							description: "replacement",
							handlerId: "h",
							parameters: Type.Object({}),
							scope_use: ["cli"],
						},
					],
				},
				invokePluginTool: async () => {
					calls.push(name);
					return { value: "replacement", effects: [] };
				},
			},
			responses: ["answer"],
		});
		onTestFinished(() => run.close());
		run.registry.revoke(name, { reason: "withdrawn", auditId: "host-test" });
		run.session.setActiveToolNames([name]);
		await run.session.prompt("test");
		expect(run.calls[0].context.tools?.map((tool) => tool.name) ?? []).not.toContain(name);
		expect(calls).toEqual([]);
	},
);

it("模型经原 Kernel 调用命令并读取结果，关闭重开不重复启动", async () => {
	let launches = 0;
	const run = await createBaselineSession({
		composition: { activation: { mode: "explicit", toolNames: ["bash", "shell"] } },
		session: { executionMode: "full-access" },
		responses: [
			({ context }) => {
				const tool = context.tools?.find((tool) => ["bash", "shell"].includes(tool.name));
				if (!tool) throw new Error("Missing command");
				launches++;
				return assistant(
					[{ type: "toolCall", id: "cmd", name: tool.name, arguments: { command: "echo managed-command" } }],
					"toolUse",
				);
			},
			"answer",
		],
	});
	onTestFinished(() => run.close());
	await run.session.prompt("command");
	expect(run.calls[1].context.messages.at(-1)).toMatchObject({
		role: "toolResult",
		toolCallId: "cmd",
		content: [{ text: expect.stringContaining("managed-command") }],
	});
	await run.reopen();
	expect(launches).toBe(1);
});

it.each(["session", "command", "grant", "deny", "allow", "revoked", "expired"])(
	"沙箱命令绑定审批和准入时的实际参数：%s",
	async (change) => {
		const run = await createBaselineSession({ responses: [] });
		onTestFinished(() => run.close());
		const sessionId = "shell-approval";
		const cwd = run.workspace;
		const commandSession = createNodeCommandSession({ cwd, sessionId });
		onTestFinished(() => {
			commandSession.dispose();
			clearSessionGrants(sessionId);
		});
		const input = { command: `echo ok > "${join(cwd, "..", "outside").replaceAll("\\", "/")}"` };
		const started: string[] = [];
		const prompts: string[] = [];
		let current = sessionId;
		const tools = createCodingAgentSandboxTools({
			cwd,
			getSessionId: () => current,
			authorization: {
				isAvailable: () => true,
				async request(_, permission) {
					prompts.push(permission.command ?? "");
					if (change === "command") input.command = "changed";
					if (change === "grant") current = "other";
					return change === "deny" ? "deny" : "allow_session";
				},
			},
			environment: {
				createToolSet: () =>
					createNodeSandboxCodingToolEnvironment({
						cwd,
						platform: "linux",
						commandSession,
						commandOperations: {
							async exec(command, _cwd, options) {
								if (change === "revoked" && started.length) clearSessionGrants(sessionId);
								if (change === "expired") {
									const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 121_000);
									try {
										options.beforeSpawn?.();
									} finally {
										clock.mockRestore();
									}
								} else options.beforeSpawn?.();
								started.push(command);
								return { exitCode: 0 };
							},
						},
						editPathPolicy: { getRejectionReason: () => undefined },
						writePathPolicy: { getRejectionReason: () => undefined },
					}),
			},
		});
		const bash = tools?.registrations.find(({ tool }) => tool.name === "bash")?.tool;
		if (!bash) throw new Error("Missing command");
		const request = {
			sessionId: change === "session" ? "other" : sessionId,
			turnId: "t",
			toolCallId: "c",
			signal: new AbortController().signal,
			input,
		};
		if (change === "revoked") {
			await bash.execute(request);
			await expect(bash.execute(request)).rejects.toThrow(/denied/);
			expect(prompts).toEqual([input.command]);
			expect(started).toEqual([input.command]);
			expect(listSessionGrants(sessionId)).toEqual([]);
		} else if (change === "allow") {
			await bash.execute(request);
			await bash.execute(request);
			expect(started).toEqual([input.command, input.command]);
			expect(prompts).toEqual([input.command]);
		} else {
			await expect(bash.execute(request)).rejects.toThrow();
			expect(started).toEqual([]);
			expect(listSessionGrants(sessionId)).toEqual([]);
			if (change === "session") expect(prompts).toEqual([]);
		}
	},
);
