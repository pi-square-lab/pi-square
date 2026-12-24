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
	operationDigest,
} from "@tengen/runtime-node/durable";
import { afterAll, expect, it, onTestFinished, vi } from "vitest";
import { managedWorkspace } from "../src/durable/managed-files.js";
import { textModel } from "../src/durable/text-binding.js";
import { commandTool, workspaceApproval, workspaceIdentity, workspaceTools } from "../src/durable/workspace-tools.js";

// 根入口会使用外置的 Node ESM，包内入口则使用源码。两者都必须在载入平台实现前拦截，绝不委托系统启动进程。
const platform = vi.hoisted(() => {
	const native = process.getBuiltinModule("child_process");
	const { syncBuiltinESMExports } = process.getBuiltinModule("module");
	const launches: { file: string; args: string[]; options: childProcess.SpawnOptions }[] = [];
	const exits: (number | "lost")[] = [];
	let unexpected = false;
	function blocked(): never {
		unexpected = true;
		throw new Error("Unexpected process launch");
	}
	function spawn(file: string, args: string[], options: childProcess.SpawnOptions) {
		launches.push({ file, args, options });
		const code = exits.shift();
		if (code === undefined) return blocked();
		const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter() });
		queueMicrotask(() => {
			child.stdout.emit("data", Buffer.from("mock output"));
			if (code === "lost") child.emit("error", new Error("unconfirmed helper result"));
			else child.emit("close", code);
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
	const base = resolve(import.meta.dirname, "../../../.tmp/tengen2/command-mock");
	await mkdir(base, { recursive: true });
	const root = await realpath(await mkdtemp(join(base, "case-")));
	onTestFinished(async () => {
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
		platform.launches.length = 0;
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
	const command = {
		windowsSandboxHostPath: join(bin, "tengen-windows-sandbox-host.exe"),
		shellPath: join(bin, "pwsh.exe"),
	};
	const setup = join(bin, "tengen-windows-sandbox-setup.exe");
	await Promise.all(
		[command.windowsSandboxHostPath, command.shellPath, setup, join(bin, "tengen-command-runner.exe")].map((file) =>
			writeFile(file, "mock"),
		),
	);
	vi.stubGlobal("process", Object.create(process, { connected: { value: true }, send: { value: vi.fn() } }));
	for (const key of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TENGEN_HOME"]) vi.stubEnv(key, home);
	vi.stubEnv("TENGEN_CODING_AGENT_DIR", join(home, "agent"));
	vi.stubEnv("SystemRoot", system);
	vi.stubEnv("TENGEN_DURABLE_ROLE", "host");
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
	const target = workspaceTools(binding.workspaceDigest, undefined, true).get(commandTool)!.target;
	function operation(id: string) {
		return { operationId: id, taskId: "1", callId: `call-${id}`, target, digest: operationDigest(input) };
	}
	function exit(code: number | "lost") {
		platform.exits.push(code);
	}
	const approvals: DurableApproval[] = [];
	async function open(epoch = 1, granted = true) {
		const group = await managedWorkspace(
			{ ...binding, workspaceCommand: granted ? true : undefined },
			epoch === 1,
			granted ? command : undefined,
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
			},
		});
		const host = createDurablePeer({
			...identity,
			role: "host",
			peer: "control",
			transport: b,
			validateApproval: group.approvals.validateApproval,
			handlers: {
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
		const start = (id: string) => worker.request("operation.start", { ...operation(id), input });
		async function pending(id: string) {
			const index = approvals.length;
			const result = start(id);
			// 等回环上的 accepted 交付后再供控制端裁决，不能在收到请求时同步批准。
			await setImmediate();
			const item = approvals[index];
			expect(item).toMatchObject(operation(id));
			expect(workspaceApproval(cwd, item)).toMatchObject({ toolName: commandTool, command: input });
			return {
				result,
				decide(allowed: boolean, retire = false) {
					revoke = retire;
					return control.request("approval.resolve", { ...item, allowed });
				},
			};
		}
		return { pending, start, close, cancel: (id: string) => worker.request("operation.cancel", operation(id)) };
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

if (process.platform === "win32") {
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
