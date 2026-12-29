import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createNodeBackgroundTaskStorage } from "@pi-square/runtime-node/coding";
import {
	createDurableIpc,
	createDurablePeer,
	createOperationHost,
	type OperationOutcome,
	operationDigest,
} from "@pi-square/runtime-node/durable";
import {
	HELPER_PROTOCOL_VERSION,
	SshConnection,
	type SshHost,
	type SshProcessRunner,
	WslConnection,
} from "@pi-square/ssh-transport";
import { unwrapLoginShellCommand } from "@pi-square/ssh-transport/testing";
import { expect, it, onTestFinished } from "vitest";
import { createSshCodingToolEnvironment } from "./ssh-tool-environment.js";

const host: SshHost = { id: "remote", target: "fixture", label: "fixture", source: "manual" };
const command = "printf sample";
const cwd = "/repo";
const input = { job: "sample" };
const scope = { family: "family", subject: "owner" };
const ok = (text = "") => ({ exitCode: 0, stdout: Buffer.from(text), stderr: "", aborted: false });

// 子进程只认识逻辑操作键；命令、目录及远端连接始终留在宿主。
const client = `
import { createDurableIpc, createDurablePeer } from "@pi-square/runtime-node/durable";
const { binding, key, input, action } = JSON.parse(process.argv[1]);
const worker = createDurablePeer({ ...binding, role: "worker", peer: "host", transport: createDurableIpc(process) });
try {
	await worker.connect();
	const body = action === "start" ? { ...key, input } : key;
	const receipt = await worker.request("operation." + action, body).catch(error => ({ code: error.code, source: error.source }));
	process.stdout.write(JSON.stringify(receipt));
} finally { worker.close(); }`;

function fixture(connection: SshConnection) {
	const directory = mkdtempSync(join(import.meta.dirname, ".operation-"));
	onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
	const target = `${connection.host.id}:sample:v1`;
	const key = { operationId: "op", taskId: "turn", callId: "call", target, digest: operationDigest(input) };
	const authorization = new AbortController();
	const store = createNodeBackgroundTaskStorage({ root: join(directory, "tasks") }).forSession(scope.family);
	const environment = createSshCodingToolEnvironment({
		connection,
		remoteCwd: cwd,
		sessionId: scope.family,
		backgroundTaskStore: store,
		editPathPolicy: { getRejectionReason: () => "disabled" },
		writePathPolicy: { getRejectionReason: () => "disabled" },
	});
	const service = environment.backgroundService;
	onTestFinished(async () => {
		environment.dispose();
		await service.shutdown();
	});
	const bash = environment.registrations.find(({ tool }) => tool.name === "bash")!.tool;
	let epoch = 0;
	let approvals = 0;
	function start(action: "start" | "get" | "cancel", requested = key) {
		const binding = { ...scope, epoch: ++epoch };
		const operations = createOperationHost({
			...binding,
			directory,
			provision: epoch === 1,
			currentEpoch: () => epoch,
			signal: authorization.signal,
			authorize: (id) => id.target === target && id.digest === key.digest,
			async approve() {
				approvals++;
				return true;
			},
			async execute(id, _, signal): Promise<OperationOutcome> {
				await bash.execute({
					sessionId: scope.family,
					turnId: id.taskId,
					toolCallId: id.callId,
					input: { command, run_in_background: true },
					signal,
				});
				const task = service.list().find((row) => row.toolCallId === id.callId);
				if (!task) throw new Error("Missing registered command");
				const stop = () => service.stop(task.id, "caller");
				if (signal.aborted) stop();
				else signal.addEventListener("abort", stop, { once: true });
				try {
					const { snapshot } = await service.wait(task.id, { maxMs: 10000 });
					if (snapshot.status === "killed") return { status: "cancelled" };
					if (snapshot.exitCode === undefined) return { status: "unknown" };
					return { status: snapshot.status === "completed" ? "succeeded" : "failed" };
				} finally {
					signal.removeEventListener("abort", stop);
				}
			},
		});
		const child = spawn(
			process.execPath,
			["--input-type=module", "-e", client, JSON.stringify({ binding, key: requested, input, action })],
			{
				cwd: import.meta.dirname,
				env: { SystemRoot: process.env.SystemRoot },
				stdio: ["ignore", "pipe", "pipe", "ipc"],
			},
		);
		const closed = once(child, "close");
		let stdout = "";
		let stderr = "";
		child.stdout?.setEncoding("utf8").on("data", (part) => {
			stdout += part;
		});
		child.stderr?.setEncoding("utf8").on("data", (part) => {
			stderr += part;
		});
		const peer = createDurablePeer({
			...binding,
			role: "host",
			peer: "worker",
			transport: createDurableIpc(child),
			handlers: {
				"operation.start": ({ input, ...id }) => operations.start(id, input),
				"operation.get": (id, ctx) => operations.get(id, ctx.signal),
				"operation.cancel": (id) => operations.cancel(id),
			},
		});
		peer.signal.addEventListener("abort", () => operations.close(), { once: true });
		onTestFinished(async () => {
			if (child.exitCode === null && !child.signalCode) child.kill();
			await closed;
			peer.close();
			operations.close();
		});
		return {
			async terminate() {
				expect(child.kill()).toBe(true);
				await closed;
			},
			async result() {
				const [code] = await closed;
				expect(code, stderr).toBe(0);
				return JSON.parse(stdout) as unknown;
			},
		};
	}
	return { start, key, authorization, store, approvals: () => approvals };
}

function helperFixture(finishedBeforeStop = false) {
	const digest = createHash("sha256")
		.update(readFileSync(import.meta.filename))
		.digest("hex");
	const methods: string[] = [];
	const offsets: number[] = [];
	const task = { id: "abcdefgh1234", pid: 42, startedMs: 1234, cwd, command, state: "live", outputSize: 3 };
	let resume: (() => void) | undefined;
	let channels = 0;
	const connection = new SshConnection(host, {
		helper: { resolveBinary: () => import.meta.filename },
		runner: {
			async run(request) {
				const cmd = unwrapLoginShellCommand(String(request.argv.at(-1)));
				if (cmd.startsWith("uname")) return ok("Linux\nx86_64\n");
				if (cmd.includes("sha256sum")) request.onStdout?.(Buffer.from(digest));
				if (cmd.includes(command)) methods.push("fallback");
				return ok("/home/sample");
			},
			open({ onStdout }) {
				channels++;
				let close!: () => void;
				const exited = new Promise<{ exitCode: number; stderr: string }>((resolve) => {
					close = () => resolve({ exitCode: 255, stderr: "offline" });
				});
				onTestFinished(close);
				return {
					exited,
					end: close,
					kill: close,
					write(bytes) {
						const { id, method, params } = JSON.parse(Buffer.from(bytes).toString("utf8"));
						const reply = (result: unknown) => onStdout(Buffer.from(`${JSON.stringify({ id, result })}\n`));
						if (method === "hello")
							return reply({ product: "pi-square", protocolVersion: HELPER_PROTOCOL_VERSION });
						methods.push(method);
						if (method === "proc.spawn") return reply(task);
						if (params.id !== task.id) throw new Error("Wrong remote task");
						if (method === "proc.remove") return reply({});
						if (method === "proc.kill") return close();
						if (method === "proc.status") {
							if (finishedBeforeStop) return reply({ ...task, state: "exited", exitCode: 0, outputSize: 6 });
							return reply(methods.includes("proc.kill") ? { ...task, state: "exited", exitCode: 143 } : task);
						}
						if (method !== "proc.read") throw new Error("Unexpected method");
						offsets.push(params.offset);
						if (offsets.length === 1) return reply({ status: task, data: "one", nextOffset: 3 });
						if (offsets.length === 2) return close();
						const status = { ...task, state: "exited", exitCode: 0, outputSize: 6 };
						if (offsets.length === 3) {
							resume = () => reply({ status, data: "two", nextOffset: 6 });
							return;
						}
						reply({ status, data: params.offset === 3 ? "two" : "", nextOffset: 6 });
					},
				};
			},
		},
	});
	return { ...fixture(connection), methods, offsets, channels: () => channels, resume: () => resume };
}

it.each(["complete", "cancel", "already-exited"])(
	"SSH 通道与 Worker 先后失联，只按原任务续读或核对停止回执：%s",
	async (mode) => {
		const remote = helperFixture(mode === "already-exited");
		const original = remote.start("start");
		await expect.poll(() => remote.resume() !== undefined, { timeout: 6000 }).toBe(true);
		await original.terminate();
		expect(await remote.start("get").result()).toEqual({ operationId: "op", status: "running" });
		if (mode !== "complete") expect(await remote.start("cancel").result()).toMatchObject({ status: "running" });
		else remote.resume()?.();
		await expect.poll(() => remote.methods).toContain("proc.remove");
		const terminal = { operationId: "op", status: mode === "cancel" ? "cancelled" : "succeeded" };
		expect(await remote.start("get").result()).toEqual(terminal);
		expect(await remote.start("start").result()).toEqual(terminal);
		expect(remote.approvals()).toBe(1);
		expect(remote.offsets).toEqual(
			mode === "complete" ? [0, 3, 3, 6] : mode === "cancel" ? [0, 3, 3] : [0, 3, 3, 3, 6],
		);
		const [record] = remote.store.list();
		expect(record.status).toBe(mode === "cancel" ? "killed" : "completed");
		expect(record.endedBy).toBe(mode === "cancel" ? "caller" : undefined);
		expect(remote.store.readOutput(record.outputFile, 0)).toBe(mode === "cancel" ? "one" : "onetwo");
		expect(remote.channels()).toBe(mode === "cancel" ? 3 : 2);
		expect(remote.methods.filter((m) => m !== "proc.read")).toEqual([
			"proc.spawn",
			...(mode !== "complete" ? ["proc.status"] : []),
			...(mode === "cancel" ? ["proc.kill", "proc.status"] : []),
			"proc.remove",
		]);
	},
	20000,
);

it("远程任务运行期间撤权，拒绝新连接取结果或重新启动", async () => {
	const remote = helperFixture();
	const original = remote.start("start");
	await expect.poll(() => remote.resume() !== undefined, { timeout: 6000 }).toBe(true);
	remote.authorization.abort();
	const rejected = { code: "failed", source: "host" };
	expect(await original.result()).toEqual(rejected);
	expect(await remote.start("get").result()).toEqual(rejected);
	expect(await remote.start("start").result()).toEqual(rejected);
	expect(remote.methods.filter((m) => m !== "proc.read")).toEqual([
		"proc.spawn",
		"proc.status",
		"proc.kill",
		"proc.status",
		"proc.remove",
	]);
	expect(remote.approvals()).toBe(1);
}, 15000);

it.each(["SSH", "WSL"])(
	"%s 普通通道已派发但无退出回执，换代重提和取消不重发",
	async (kind) => {
		const sent: string[][] = [];
		const runner: SshProcessRunner = {
			async run({ argv }) {
				const script = unwrapLoginShellCommand(String(argv.at(-1)));
				if (script.startsWith("uname")) return ok("Linux\nx86_64\n");
				if (script.includes("kill -TERM") && !script.includes(command)) return ok();
				sent.push([...argv]);
				return { ...ok(), exitCode: null };
			},
		};
		const connection =
			kind === "SSH"
				? new SshConnection(host, { runner })
				: new WslConnection({ id: "wsl", label: "fixture", distro: "Sample" }, { runner });
		const remote = fixture(connection);
		for (const action of ["start", "get", "cancel", "start"] as const)
			expect(await remote.start(action).result()).toEqual({ operationId: "op", status: "unknown" });
		expect(await remote.start("start", { ...remote.key, target: "other:sample:v1" }).result()).toEqual({
			code: "failed",
			source: "host",
		});
		expect(sent).toHaveLength(1);
		expect(unwrapLoginShellCommand(sent[0].at(-1)!)).toContain(command);
		if (kind === "WSL") expect(sent[0].slice(0, 5)).toEqual(["-d", "Sample", "--exec", "/bin/sh", "-c"]);
		expect(remote.approvals()).toBe(1);
	},
	15000,
);
