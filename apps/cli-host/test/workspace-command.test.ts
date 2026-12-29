import type * as childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import {
	createDurableLoopback,
	createDurablePeer,
	type DurableApproval,
	type DurableParams,
	operationDigest,
} from "@pi-square/runtime-node/durable";
import { prepareDurableDirectory } from "@pi-square/runtime-pi-durable";
import { afterAll, expect, it, onTestFinished, vi } from "vitest";
import { managedWorkspace } from "../src/durable/managed-files.js";
import { textModel } from "../src/durable/text-binding.js";
import {
	backgroundCommandTool,
	commandTool,
	workspaceApproval,
	workspaceIdentity,
	workspaceTools,
} from "../src/durable/workspace-tools.js";
import { useCliHome } from "./support/cli-home.js";

// 根入口会使用外置的 Node ESM，包内入口则使用源码。两者都必须在载入平台实现前拦截，绝不委托系统启动进程。
const platform = vi.hoisted(() => {
	const native = process.getBuiltinModule("child_process");
	const { syncBuiltinESMExports } = process.getBuiltinModule("module");
	const launches: { file: string; args: string[]; options: childProcess.SpawnOptions }[] = [];
	const exits: (number | "lost" | "hold")[] = [];
	const stopped: string[] = [];
	let unexpected = false;
	function blocked(): never {
		unexpected = true;
		throw new Error("Unexpected process launch");
	}
	function spawn(file: string, args: string[], options: childProcess.SpawnOptions) {
		launches.push({ file, args, options });
		const code = exits.shift();
		if (code === undefined) return blocked();
		const child = Object.assign(new EventEmitter(), {
			stdout: new EventEmitter(),
			kill() {
				stopped.push(args.at(-1)!);
				queueMicrotask(() => child.emit("close", null));
				return true;
			},
		});
		queueMicrotask(() => {
			child.stdout.emit("data", Buffer.from("mock output"));
			if (code === "lost") child.emit("error", new Error("unconfirmed helper result"));
			else if (code !== "hold") child.emit("close", code);
		});
		return child;
	}
	const stub = {
		spawn,
		spawnSync: blocked,
		exec: blocked,
		execSync: blocked,
		execFile: blocked,
		execFileSync: blocked,
		fork: blocked,
	};
	const original = Object.fromEntries(Object.keys(stub).map((key) => [key, Reflect.get(native, key)]));
	Object.assign(native, stub);
	syncBuiltinESMExports();
	return {
		stub,
		launches,
		stopped,
		exits,
		restore() {
			Object.assign(native, original);
			syncBuiltinESMExports();
			if (unexpected) throw new Error("Unexpected process launch");
		},
	};
});
vi.mock("node:child_process", async (original) => ({ ...(await original<typeof childProcess>()), ...platform.stub }));
afterAll(() => platform.restore());

const input = { command: "mock-foreground", timeout: 12 };
async function fixture() {
	const base = resolve(import.meta.dirname, "../../../.tmp/pi-square/command-mock");
	await mkdir(base, { recursive: true });
	const root = await realpath(await mkdtemp(join(base, "case-")));
	onTestFinished(async () => {
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
		platform.launches.length = 0;
		platform.stopped.length = 0;
		platform.exits.length = 0;
		await rm(root, { recursive: true, force: true });
	});
	const cwd = join(root, "project");
	const directory = join(root, "sessions");
	const temp = join(root, "private");
	const bin = join(root, "bin");
	const system = join(root, "Windows");
	const home = join(root, "home");
	await Promise.all([cwd, directory, temp, bin, system, home].map((path) => mkdir(path)));
	await prepareDurableDirectory(directory, true);
	const command = {
		windowsSandboxHostPath: join(bin, "pi-square-windows-sandbox-host.exe"),
		shellPath: join(bin, "pwsh.exe"),
	};
	const setup = join(bin, "pi-square-windows-sandbox-setup.exe");
	await Promise.all(
		[command.windowsSandboxHostPath, command.shellPath, setup, join(bin, "pi-square-command-runner.exe")].map(
			(file) => writeFile(file, "mock"),
		),
	);
	vi.stubGlobal("process", Object.create(process, { connected: { value: true }, send: { value: vi.fn() } }));
	useCliHome(home);
	for (const key of ["APPDATA", "LOCALAPPDATA"]) vi.stubEnv(key, home);
	vi.stubEnv("SystemRoot", system);
	vi.stubEnv("PI_SQUARE_DURABLE_ROLE", "host");
	for (const key of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(key, temp);
	const scope = { cwd, family: "family", agentId: "agent", subject: "test", revision: "r1" };
	const binding = {
		scope,
		directory,
		families: [scope.family],
		desktopText: true as const,
		workspaceDigest: workspaceIdentity(cwd),
		model: textModel("offline", "mock", 8192, 1024),
		readTargets: [],
		createTargets: [],
		batchDigest: undefined,
		instructionDigest: "a".repeat(64),
		resolveScope: (id: string) => (id === scope.family ? scope : undefined),
	};
	const commands = workspaceTools(binding.workspaceDigest, undefined, true, true);
	function operation(id: string, background = false) {
		const target = commands.get(background ? backgroundCommandTool : commandTool)!.target;
		return {
			operationId: background ? operationDigest(id) : id,
			taskId: "1",
			callId: `call-${id}`,
			target,
			digest: operationDigest(input),
		};
	}
	function exit(code: number | "lost" | "hold") {
		platform.exits.push(code);
	}
	const approvals: DurableApproval[] = [];
	async function open(epoch = 1, granted = true, background?: true) {
		const states: DurableParams<"command.changed">[] = [];
		const group = await managedWorkspace(
			{ ...binding, workspaceCommand: granted ? true : undefined, workspaceBackground: background },
			epoch === 1,
			granted ? { ...command, background } : undefined,
			granted ? temp : undefined,
		);
		if (!group) throw new Error("Missing workspace");
		const identity = { subject: scope.subject, family: scope.family, epoch };
		const [a, b] = createDurableLoopback();
		const [c, d] = createDurableLoopback();
		let revoke = false;
		const control = createDurablePeer({
			...identity,
			role: "control",
			peer: "host",
			transport: a,
			handlers: {
				"approval.request": (item) => {
					approvals.push(item);
					return { accepted: true };
				},
				"approval.retire": () => ({ accepted: true }),
				"command.changed": (state) => {
					states.push(state);
					return { accepted: true };
				},
			},
		});
		const host = createDurablePeer({
			...identity,
			role: "host",
			peer: "control",
			transport: b,
			validateApproval: group.approvals.validateApproval,
			handlers: {
				...group.approvals.interactions,
				"approval.resolve": (decision, context) => {
					const accepted = group.approvals.interactions["approval.resolve"]!(decision, context);
					// 在原裁决已送达、S1 复核尚未恢复的同步边界替换假程序。
					if (decision.allowed && revoke) writeFileSync(setup, "new generation");
					return accepted;
				},
			},
		});
		const connection = group.attach(epoch, host, scope);
		const service = createDurablePeer({
			...identity,
			role: "host",
			peer: "worker",
			transport: c,
			handlers: connection.handlers,
		});
		const worker = createDurablePeer({ ...identity, role: "worker", peer: "host", transport: d });
		let closed = false;
		function close() {
			if (closed) return;
			closed = true;
			worker.close();
			service.close();
			host.close();
			control.close();
			return connection.close();
		}
		onTestFinished(close);
		await Promise.all([host.connect(), worker.connect()]);
		const start = (id: string, job: boolean = !!background) =>
			worker.request("operation.start", { ...operation(id, job), input });
		async function pending(id: string) {
			const index = approvals.length;
			const result = start(id);
			// 等回环上的 accepted 交付后再供控制端裁决，不能在收到请求时同步批准。
			await setImmediate();
			const item = approvals[index];
			expect(item).toMatchObject(operation(id, background));
			expect(workspaceApproval(cwd, item)).toMatchObject({
				toolName: background ? backgroundCommandTool : commandTool,
				command: input,
			});
			return {
				result,
				decide(allowed: boolean, retire = false) {
					revoke = retire;
					return control.request("approval.resolve", { ...item, allowed });
				},
			};
		}
		return {
			pending,
			start,
			close,
			control,
			worker,
			states,
			cancel: (id: string) => worker.request("operation.cancel", operation(id, background)),
		};
	}
	return { open, approvals, binding, command, temp, exit };
}

it("文件授权不能隐式启用命令，缺少专属命令材料也不得装配", async () => {
	const { binding, open, command, temp, approvals } = await fixture();
	await expect(managedWorkspace(binding, true, command, temp)).rejects.toThrow("Invalid workspace provision");
	await expect(managedWorkspace({ ...binding, workspaceCommand: true }, true)).rejects.toThrow(
		"Invalid workspace provision",
	);
	const session = await open(1, false);
	await expect(session.start("forbidden")).rejects.toThrow();
	expect(approvals).toEqual([]);
	expect(platform.launches).toEqual([]);
});

it("后台命令只能作为另选的独立目标，不能修改前台参数提权", async () => {
	const { binding, command, temp } = await fixture();
	const tools = workspaceTools(binding.workspaceDigest, true, true);
	expect(tools.has(backgroundCommandTool)).toBe(false);
	expect(tools.get(commandTool)?.accepts({ ...input, run_in_background: true })).toBe(false);
	await expect(
		managedWorkspace({ ...binding, workspaceCommand: true }, true, { ...command, background: true }, temp),
	).rejects.toThrow("Invalid workspace provision");
});

if (process.platform === "win32") {
	it("后台命令只返回票据，按原连接查看，关闭或重开不补发", async () => {
		const { open, approvals, exit } = await fixture();
		const foreground = await open();
		await expect(foreground.start("bg", true)).rejects.toThrow();
		await foreground.close();
		const first = await open(2, true, true);
		const denied = await first.pending("denied");
		await denied.decide(false);
		expect((await denied.result).status).toBe("failed");
		expect(first.states).toEqual([]);
		const job = await first.pending("bg");
		exit(0);
		await job.decide(true);
		const ticket = await job.result;
		expect(ticket.status).toBe("succeeded");
		await expect.poll(() => first.states.at(-1)?.status).toBe("completed");
		const id = first.states[0].id;
		expect(first.states.map((s) => s.status)).toEqual(["running", "completed"]);
		expect(ticket.output).toContain(id);
		const ref = {
			operationId: operationDigest("bg"),
			taskId: "1",
			callId: "call-bg",
			digest: operationDigest(input),
		};
		await expect(first.worker.request("command.inspect", ref)).rejects.toMatchObject({ code: "forbidden" });
		expect(await first.worker.request("command.settled", ref)).toEqual({ accepted: true });
		await expect(first.worker.request("command.settled", ref, { requestId: "cached" })).rejects.toMatchObject({
			code: "invalid",
		});
		await expect(first.worker.request("command.settled", { ...ref, callId: "other" })).rejects.toThrow();
		await expect(first.control.request("command.inspect", { ...ref, callId: "unrelated" })).rejects.toThrow();
		expect(await first.control.request("command.inspect", ref)).toMatchObject({
			id,
			status: "completed",
			cleared: false,
		});
		expect(JSON.stringify([ticket, first.states])).not.toContain("mock output");
		await expect(first.worker.request("command.output", { id })).rejects.toMatchObject({ code: "forbidden" });
		expect(await first.control.request("command.output", { id })).toEqual({ output: "mock output" });
		await first.control.request("command.clear", { ids: [id] });
		expect(await first.control.request("command.output", { id })).toEqual({});
		expect(await first.start("bg")).toEqual(ticket);
		await first.close();
		const second = await open(3, true, true);
		expect(await second.control.request("command.output", { id })).toEqual({});
		expect(await second.worker.request("command.settled", ref)).toEqual({ accepted: true });
		expect(await second.control.request("command.inspect", ref)).toMatchObject({
			id,
			status: "completed",
			cleared: true,
		});
		expect(await second.start("bg")).toEqual(ticket);
		expect(platform.launches).toHaveLength(1);
		expect(approvals).toHaveLength(2);
	});

	it("已受理命令不随父轮停止；单独停止及关闭会话等待执行端取消，未核实不伪造退出", async () => {
		const { open, exit } = await fixture();
		const session = await open(1, true, true);
		for (const [index, id] of ["stop", "close"].entries()) {
			const job = await session.pending(id);
			exit("hold");
			await job.decide(true);
			await job.result;
			await expect.poll(() => platform.launches.length).toBe(index + 1);
			const task = session.states.at(-1)!;
			await session.cancel(id);
			expect(platform.stopped).toHaveLength(index);
			expect(await session.control.request("command.output", { id: task.id })).toEqual({});
			if (index === 0) {
				const ref = {
					operationId: task.operationId,
					taskId: "1",
					callId: task.callId,
					digest: operationDigest(input),
				};
				expect(await session.worker.request("command.settled", ref)).toEqual({ accepted: false });
				const another = await session.pending("overlap");
				await another.decide(true);
				expect((await another.result).status).toBe("failed");
				await session.control.request("command.stop", { id: task.id });
				expect(session.states.at(-1)?.status).toBe("unconfirmed");
				expect(await session.worker.request("command.settled", ref)).toEqual({ accepted: false });
			} else await session.close();
			expect(platform.stopped).toHaveLength(index + 1);
		}
	});
	it("逐次审批：拒绝、取消及迟到批准都不派发，批准后平台换代也使许可失效", async () => {
		const { open, approvals } = await fixture();
		const session = await open();
		const denied = await session.pending("denied");
		await denied.decide(false);
		await expect(denied.result).resolves.toMatchObject({ status: "failed" });
		const cancelled = await session.pending("cancelled");
		await session.cancel("cancelled");
		await expect(cancelled.result).resolves.toMatchObject({ status: "cancelled" });
		await expect(cancelled.decide(true)).rejects.toThrow();
		const retired = await session.pending("retired");
		await expect(retired.decide(true, true)).resolves.toEqual({ accepted: true });
		await expect(retired.result).resolves.toMatchObject({ status: "failed" });
		expect(approvals).toHaveLength(3);
		expect(platform.launches).toEqual([]);
	});

	it("S1 只派发获准的前台命令，原键重复和换代后重提均只读原收据", async () => {
		const { binding, open, approvals, exit, command } = await fixture();
		const first = await open();
		const request = await first.pending("ok");
		expect(platform.launches).toEqual([]);
		exit(0);
		await request.decide(true);
		const receipt = await request.result;
		expect(receipt).toMatchObject({ operationId: "ok", status: "succeeded", output: "mock output" });
		await expect(first.start("ok")).resolves.toEqual(receipt);
		await first.close();
		const second = await open(2);
		await expect(second.start("ok")).resolves.toEqual(receipt);
		expect(approvals).toHaveLength(1);
		expect(platform.launches).toHaveLength(1);
		const { file, args, options } = platform.launches[0];
		expect(file).toBe(command.windowsSandboxHostPath);
		expect(options.cwd).toBe(binding.scope.cwd);
		expect(args[args.indexOf("--network") + 1]).toBe("none");
		expect(args[args.indexOf("--timeout-ms") + 1]).toBe("12000");
		expect(args.slice(args.indexOf("--"))).toEqual([
			"--",
			command.shellPath,
			"-NoLogo",
			"-NoProfile",
			"-NonInteractive",
			"-Command",
			input.command,
		]);
	});

	it("非零退出保存明确失败，平台失联保留未知，重复同一操作均不重启", async () => {
		const { open, approvals, exit } = await fixture();
		const session = await open();
		for (const [id, code] of [
			["failed", 7],
			["unknown", "lost"],
		] as const) {
			const request = await session.pending(id);
			exit(code);
			await request.decide(true);
			const receipt = await request.result;
			expect(receipt.status).toBe(id);
			if (code === 7) expect(receipt.output).toContain("Command exited with code 7");
			else expect(receipt).not.toHaveProperty("output");
			await expect(session.start(id)).resolves.toEqual(receipt);
		}
		await session.close();
		const reopened = await open(2);
		await expect(reopened.start("unknown")).resolves.toEqual({ operationId: "unknown", status: "unknown" });
		expect(approvals).toHaveLength(2);
		expect(platform.launches).toHaveLength(2);
	});
} else {
	it("非 Windows 平台拒绝命令绑定，不回退到本机执行", async () => {
		const { open } = await fixture();
		await expect(open()).rejects.toThrow("Expected an isolated Windows command Host");
		expect(platform.launches).toEqual([]);
	});
}
