import { fork, spawn } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished, vi } from "vitest";
import {
	createDurableIpc,
	createDurablePeer,
	createDurableProcesses,
	createDurableSupervisor,
	type DurableChild,
	type DurableSupervisorOptions,
	readDurableHostInput,
} from "../src/durable.js";
import { createChildInputWriter } from "../src/durable-supervisor/host-input.js";
import { bootstrapSample, childEntry, groupScope, scope } from "./support/durable-child.js";

function diagnostics() {
	const records: unknown[] = [];
	const listen = (record: unknown) => records.push(record);
	const events = channel("pi-square.runtime-node.durable");
	events.subscribe(listen);
	onTestFinished(() => {
		events.unsubscribe(listen);
	});
	return records;
}

function temporary() {
	const directory = mkdtempSync(join(import.meta.dirname, ".supervisor-"));
	onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
	return directory;
}

function setup(mode = "normal", directory = "", overrides: Partial<DurableSupervisorOptions> = {}) {
	const peers = new Map<DurableChild, ReturnType<typeof createDurablePeer>>();
	const order: string[] = [];
	const supervisor = createDurableSupervisor({
		host: { entry: childEntry },
		worker: { entry: childEntry, args: () => [mode, directory] },
		backoffMs: 1,
		async connect(binding) {
			const { role, child, epoch, signal } = binding;
			order.push(`connect:${role}:${epoch}`);
			const peer = createDurablePeer({
				...scope,
				role: "control",
				peer: role,
				epoch,
				signal,
				transport: createDurableIpc(child),
			});
			peers.set(binding, peer);
			await peer.connect();
		},
		async drain(binding) {
			const peer = peers.get(binding)!;
			order.push(`drain:${binding.role}:${binding.epoch}`);
			expect(await peer.request("drain", {})).toEqual({ accepted: true });
			expect(await peer.request("close", {})).toEqual({ accepted: true });
		},
		...overrides,
	});
	onTestFinished(async () => {
		await supervisor.close();
	});
	return { supervisor, order, peers };
}

function exited({ child }: DurableChild) {
	return child.exitCode !== null || child.signalCode !== null;
}

async function crash(binding: DurableChild) {
	const dead = once(binding.child, "exit");
	expect(binding.child.kill("SIGKILL")).toBe(true);
	await dead;
	expect(binding.signal.aborted).toBe(true);
}

it("按角色握手，控制端只见就绪的 Worker；关闭时先交回 Worker 再释放 Host", async () => {
	vi.stubEnv("PI_SQUARE_TEST_PRIVATE", "not-for-children");
	onTestFinished(() => {
		vi.unstubAllEnvs();
	});
	const { supervisor, order, peers } = setup();
	const starting = supervisor.start();
	expect(supervisor.current("worker")).toBeUndefined();
	await starting;
	const worker = supervisor.current("worker")!;
	const host = supervisor.current("host")!;
	expect(host.child.pid).not.toBe(worker.child.pid);
	expect(host.child.stdin).toBeNull();
	expect(worker.child.stdin).toBeNull();
	expect(await peers.get(worker)!.request("open", { sessionId: "s", backend: "durable" })).toEqual({
		sessionId: "s",
		position: 1,
	});
	const closed = supervisor.close();
	expect(supervisor.current("worker")).toBeUndefined();
	await Promise.all([closed, supervisor.close()]);
	expect(order).toEqual(["connect:host:1", "connect:worker:1", "drain:worker:1", "drain:host:1"]);
	expect([host, worker].every(exited)).toBe(true);
	await expect(supervisor.restart("worker")).rejects.toThrow("closed");
});

it("硬撤销同步退休两端，不再排空已断连 Worker，等待实际退出", async () => {
	const { supervisor, order } = setup();
	await supervisor.start();
	const bindings = [supervisor.current("host")!, supervisor.current("worker")!];
	const terminating = supervisor.terminate();
	expect(bindings.every((child) => child.signal.aborted)).toBe(true);
	await Promise.all([terminating, supervisor.close()]);
	expect(bindings.every(exited)).toBe(true);
	expect(order).toEqual(["connect:host:1", "connect:worker:1"]);
	await expect(supervisor.restart("host")).rejects.toThrow("closed");
});

it("排空中升级为硬撤销：正常关闭失败，但强制退出可独立确认", async () => {
	let draining!: () => void;
	const ready = new Promise<void>((done) => {
		draining = done;
	});
	const peers = new Map<DurableChild, ReturnType<typeof createDurablePeer>>();
	const supervisor = createDurableSupervisor({
		host: { entry: childEntry },
		worker: { entry: childEntry, args: () => ["blocked"] },
		async connect(binding) {
			const peer = createDurablePeer({
				...scope,
				role: "control",
				peer: binding.role,
				epoch: binding.epoch,
				signal: binding.signal,
				transport: createDurableIpc(binding.child),
			});
			peers.set(binding, peer);
			await peer.connect();
		},
		async drain(binding) {
			const task = peers.get(binding)!.request("drain", {});
			draining();
			await task;
		},
	});
	await supervisor.start();
	const graceful = expect(supervisor.close()).rejects.toThrow();
	await ready;
	await Promise.all([graceful, supervisor.terminate()]);
	expect([...peers.keys()].every(exited)).toBe(true);
});

it("仅 Host 通过独占 stdin 读取本代 64 KiB 原始输入，原握手和 Worker 单独重启仍正常", async () => {
	const entry = { entry: childEntry, args: () => ["bootstrap"] };
	const issued: Uint8Array[] = [];
	const group = createDurableProcesses({
		scope: groupScope,
		host: entry,
		worker: entry,
		async hostInput(epoch, signal) {
			signal.throwIfAborted();
			const bytes = bootstrapSample(epoch);
			issued.push(bytes);
			return bytes;
		},
	});
	onTestFinished(() => group.close());
	await group.start();
	expect(group.current("host")?.child.stdin?.writableFinished).toBe(true);
	expect(group.current("worker")?.child.stdin).toBeNull();
	await group.restart("worker");
	expect(issued).toHaveLength(1);
	await group.restart("host");
	expect(group.current("host")?.epoch).toBe(2);
	expect(issued).toHaveLength(2);
	expect(issued.every((bytes) => bytes.every((byte) => byte === 0))).toBe(true);
}, 15000);

it("Host 与多个 Worker 各自独占匿名输入，单槽换代不刷新其他输入", async () => {
	const entry = { entry: childEntry, args: () => ["bootstrap-both"] };
	const issued: Uint8Array[] = [];
	const supply = (seed: number) => async (epoch: number, signal: AbortSignal) => {
		signal.throwIfAborted();
		const bytes = bootstrapSample(seed + epoch);
		issued.push(bytes);
		return bytes;
	};
	const group = createDurableProcesses({
		scope: groupScope,
		host: entry,
		worker: entry,
		workerCount: 2,
		hostInput: supply(0),
		workerInput: supply(128),
	});
	onTestFinished(() => group.terminate());
	await group.start();
	expect(issued).toHaveLength(3);
	const first = group.current("worker", 0);
	await group.restart("worker", 1);
	expect(issued).toHaveLength(4);
	expect(group.current("worker", 0)).toBe(first);
	expect(issued.every((bytes) => bytes.every((byte) => byte === 0))).toBe(true);
	await group.close();
}, 20000);

it("仅 Worker 取数时不打开 Host 管道，换代重新签发", async () => {
	const worker = { entry: childEntry, args: () => ["bootstrap-both"] };
	const group = createDurableProcesses({
		scope: groupScope,
		host: { entry: childEntry, args: () => ["bootstrap-worker-only"] },
		worker,
		workerInput: async (epoch) => bootstrapSample(epoch + 128),
	});
	onTestFinished(() => group.terminate());
	await group.start();
	expect(group.current("host")?.child.stdin).toBeNull();
	expect(group.current("worker")?.child.stdin?.writableFinished).toBe(true);
	await group.restart("worker");
	expect(group.current("worker")?.epoch).toBe(2);
	await group.close();
}, 15000);

it("不同角色不得重复签发相同底层内存的重叠视图", async () => {
	const bytes = bootstrapSample(1);
	const { supervisor } = setup("normal", "", {
		host: { entry: childEntry, args: () => ["consume-input"] },
		hostInput: async () => bytes,
		workerInput: async () => {
			bytes.fill(7);
			return bytes.subarray(1);
		},
	});
	await expect(supervisor.start()).rejects.toThrow(/^Durable Worker input failed$/);
	expect(bytes.subarray(1).every((byte) => byte === 0)).toBe(true);
});

it("Worker 签发失败只暴露固定错误，不把 Host 输入回退给 Worker", async () => {
	const records = diagnostics();
	const { supervisor, peers } = setup("normal", "", {
		workerInput: async () => {
			throw new Error("private prompt");
		},
	});
	await expect(supervisor.start()).rejects.toThrow(/^Durable Worker input failed$/);
	expect([...peers.keys()].every(exited)).toBe(true);
	expect(records).toContainEqual({ version: 1, event: "handshake_failed", role: "worker", index: 0, epoch: 1 });
	expect(JSON.stringify(records)).not.toMatch(/private prompt|childEntry|\.ts|pid|cwd/);
});

it.each([0, 65537])("父端拒绝长度 %i，启动回滚且不发布 Worker", async (length) => {
	const { supervisor } = setup("normal", "", { hostInput: async () => new Uint8Array(length) });
	await expect(supervisor.start()).rejects.toThrow("Host input");
	expect(supervisor.current("host")).toBeUndefined();
	expect(supervisor.current("worker")).toBeUndefined();
});

it("输入生成异常不携带原始诊断，重复缓冲不得用于下代", async () => {
	const bytes = new Uint8Array([7, 8]);
	const { supervisor } = setup("normal", "", {
		host: { entry: childEntry, args: () => ["consume-input"] },
		hostInput: async (epoch) => {
			if (epoch === 3) throw Error("private-test-value");
			return epoch === 1 ? bytes : bytes.subarray(1);
		},
	});
	await supervisor.start();
	bytes.fill(8);
	await expect(supervisor.restart("host")).rejects.toThrow("Host input");
	await expect(supervisor.restart("host")).rejects.toThrow(/^Durable Host input failed$/);
	expect(supervisor.current("worker")).toBeUndefined();
});

it.each(["shutdown", "timeout"])(
	"输入等待与握手共用期限：%s 撤销回调且迟到数据不再发送",
	async (mode) => {
		let ready!: (signal: AbortSignal) => void;
		const entered = new Promise<AbortSignal>((resolve) => {
			ready = resolve;
		});
		let deliver!: (input: Uint8Array) => void;
		const pending = new Promise<Uint8Array>((resolve) => {
			deliver = resolve;
		});
		const { supervisor } = setup("normal", "", {
			timeoutMs: 1500,
			hostInput: (_, signal) => {
				ready(signal);
				return pending;
			},
		});
		const startup = supervisor.start();
		const signal = await entered;
		const failed = expect(startup).rejects.toThrow(mode === "timeout" ? "timed out" : "interrupted");
		if (mode === "shutdown") await supervisor.close();
		await failed;
		expect(signal.aborted).toBe(true);
		const bytes = new Uint8Array([42]);
		deliver(bytes);
		await expect.poll(() => bytes[0]).toBe(0);
		expect(supervisor.current("host")).toBeUndefined();
	},
	10000,
);

it("EPIPE 与底层错误不携带输入，释放缓冲和写端", async () => {
	const bytes = new Uint8Array([8]);
	const pipe = new Writable({
		write(_chunk, _encoding, done) {
			done(Object.assign(new Error("private-test-value"), { code: "EPIPE" }));
		},
	});
	const write = createChildInputWriter();
	await expect(write("host", async () => bytes, pipe, 1, new AbortController().signal)).rejects.toThrow(
		/^Durable Host input failed$/,
	);
	expect(bytes[0]).toBe(0);
	expect(pipe.destroyed).toBe(true);
});

it("Host 提前关闭读端时拒绝发布并回收进程", async () => {
	const directory = temporary();
	const marker = join(directory, "closed");
	const { supervisor } = setup("normal", "", {
		host: { entry: childEntry, args: () => ["closed-input", directory] },
		timeoutMs: 2000,
		hostInput: async () => {
			await expect.poll(() => existsSync(marker), { timeout: 5000 }).toBe(true);
			return bootstrapSample(1);
		},
	});
	// Windows 上写端也可能一直等待未读字节被消费，必须随同一次握手超时回滚。
	await expect(supervisor.start()).rejects.toThrow(/Host input|interrupted|disconnected|handshake timed out/i);
	expect(supervisor.current("worker")).toBeUndefined();
	const pid = Number(readFileSync(marker, "utf8"));
	expect(() => process.kill(pid, 0)).toThrow();
}, 10000);

it.each([
	["host", 0, 0],
	["host", 1, 1],
	["host", 65537, 0],
	["worker", 1, 0],
] as const)("读取端独立核验 %s 角色和 %i 字节", async (role, length, accepted) => {
	const child = fork(childEntry, ["read-input"], {
		execArgv: [],
		stdio: ["pipe", "ignore", "ignore", "ipc"],
		env: { SystemRoot: process.env.SystemRoot, PI_SQUARE_DURABLE_ROLE: role, PI_SQUARE_DURABLE_EPOCH: "1" },
	});
	const dead = once(child, "exit");
	onTestFinished(async () => {
		if (child.exitCode === null && child.signalCode === null) child.kill();
		await dead;
	});
	const response = once(child, "message");
	child.stdin!.end(new Uint8Array(length));
	expect((await response)[0]).toBe(accepted);
});

it("普通调用者及仅有角色环境、没有独立 Host 父 IPC 的进程拒绝读取", async () => {
	await expect(readDurableHostInput()).rejects.toThrow("Host input");
	const child = spawn(process.execPath, [fileURLToPath(childEntry), "read-input"], {
		stdio: ["pipe", "ignore", "ignore"],
		env: { SystemRoot: process.env.SystemRoot, PI_SQUARE_DURABLE_ROLE: "host", PI_SQUARE_DURABLE_EPOCH: "1" },
		timeout: 4000,
	});
	const dead = once(child, "exit");
	child.stdin.end(new Uint8Array([7]));
	expect((await dead)[0]).toBe(74);
});

it("Worker 强退后合并同代重启，拒绝并发换 Host；旧 RPC 失效且连续崩溃会熔断", async () => {
	const records = diagnostics();
	const { supervisor, peers } = setup("normal", "", { maxRestarts: 1 });
	await supervisor.start();
	const host = supervisor.current("host");
	const first = supervisor.current("worker")!;
	await crash(first);
	const restarting = supervisor.restart("worker");
	expect(supervisor.restart("worker")).toBe(restarting);
	await expect(supervisor.restart("host")).rejects.toThrow("busy");
	await restarting;
	expect(supervisor.current("host")).toBe(host);
	const second = supervisor.current("worker")!;
	const open = (binding: DurableChild) => peers.get(binding)!.request("open", { sessionId: "s", backend: "durable" });
	await expect(open(first)).rejects.toMatchObject({ retryable: false });
	await expect(open(second)).resolves.toEqual({ sessionId: "s", position: 2 });
	await crash(second);
	await expect(supervisor.restart("worker")).rejects.toThrow("circuit open");
	await supervisor.close();
	expect(records).toEqual([
		{ version: 1, event: "ready", role: "host", index: 0, epoch: 1 },
		{ version: 1, event: "ready", role: "worker", index: 0, epoch: 1 },
		{ version: 1, event: "lost", role: "worker", index: 0, epoch: 1 },
		{ version: 1, event: "restart", role: "worker", index: 0, attempt: 1 },
		{ version: 1, event: "ready", role: "worker", index: 0, epoch: 2 },
		{ version: 1, event: "lost", role: "worker", index: 0, epoch: 2 },
		{ version: 1, event: "circuit_open", role: "worker", index: 0, attempt: 1 },
	]);
	expect(supervisor.current("worker")).toBeUndefined();
});

it("要求换代后立即暂停 Worker 准入，退避中关闭不能再派生进程", async () => {
	const { supervisor, order } = setup("normal", "", { backoffMs: 30_000 });
	await supervisor.start();
	const worker = supervisor.current("worker")!;
	const dead = once(worker.child, "exit");
	const restarting = supervisor.restart("worker");
	const visible = supervisor.current("worker");
	await dead;
	const rejected = expect(restarting).rejects.toThrow(/abort/i);
	await supervisor.close();
	await rejected;
	expect(visible?.epoch).toBeUndefined();
	expect(order).toEqual(["connect:host:1", "connect:worker:1", "drain:worker:1", "drain:host:1"]);
});

it("Host 被杀立即退休同批 Worker，重新握手前不能单独恢复 Worker", async () => {
	const { supervisor } = setup();
	await supervisor.start();
	const worker = supervisor.current("worker")!;
	await crash(supervisor.current("host")!);
	expect(worker.signal.aborted).toBe(true);
	expect(supervisor.current("worker")).toBeUndefined();
	await expect(supervisor.restart("worker")).rejects.toThrow("host unavailable");
	await supervisor.restart("host");
	expect(exited(worker)).toBe(true);
	expect(supervisor.current("host")?.epoch).toBe(2);
	expect(supervisor.current("worker")?.epoch).toBe(2);
});

it("后继 Worker 握手失败时整组回滚，握手期间只可见已就绪的 Host", async () => {
	const hosts: (DurableChild | undefined)[] = [];
	const { supervisor, order, peers } = setup("normal", "", {
		workerCount: 2,
		worker: {
			entry: childEntry,
			args(epoch) {
				hosts.push(supervisor.current("host"));
				expect(supervisor.current("worker")).toBeUndefined();
				return [epoch === 2 ? "incompatible" : "normal"];
			},
		},
	});
	await expect(supervisor.start()).rejects.toThrow();
	expect(order).toEqual(["connect:host:1", "connect:worker:1", "connect:worker:2", "drain:worker:1", "drain:host:1"]);
	const [host] = peers.keys();
	expect(hosts.every((item) => item === host)).toBe(true);
	expect([...peers.keys()].every(exited)).toBe(true);
	expect(supervisor.current("worker", 1)).toBeUndefined();
});

it("两个实例不能同时持有同一 SQLite 写锁；启动失败回滚 Host，原写者强退后才可交接", async () => {
	const directory = temporary();
	const { supervisor } = setup("writer", directory);
	await supervisor.start();
	const competing = setup("writer", directory);
	await expect(competing.supervisor.start()).rejects.toThrow();
	expect([...competing.peers.keys()].every(exited)).toBe(true);
	expect(competing.order).toEqual(["connect:host:1", "connect:worker:1", "drain:host:1"]);
	await crash(supervisor.current("worker")!);
	await supervisor.restart("worker");
	expect(supervisor.current("worker")?.epoch).toBe(2);
}, 15_000);

it.each(["incompatible", "old-version", "silent"])("Worker 握手失败 %s，不发布会话并反序回收", async (mode) => {
	const { supervisor, order, peers } = setup(mode, "", { timeoutMs: 1_500 });
	await expect(supervisor.start()).rejects.toThrow(
		mode === "silent" ? "handshake timed out" : /interrupted|disconnected|invalid/i,
	);
	expect(order).toEqual(["connect:host:1", "connect:worker:1", "drain:host:1"]);
	expect([...peers.keys()].every(exited)).toBe(true);
	expect(supervisor.current("host")).toBeUndefined();
});

it.each(["blocked", "stuck"])(
	"Worker 排空或清理阻塞 %s，强制收尾不冒充成功，仍回收 Host",
	async (mode) => {
		const { supervisor, order, peers } = setup(mode, "", { timeoutMs: 1_500 });
		await supervisor.start();
		await expect(supervisor.restart("worker")).rejects.toThrow(
			mode === "blocked" ? "drain timed out" : "unconfirmed",
		);
		await supervisor.close();
		expect(order).toEqual(["connect:host:1", "connect:worker:1", "drain:worker:1", "drain:host:1"]);
		expect([...peers.keys()].every(exited)).toBe(true);
	},
	10_000,
);

it("父 IPC 失联，持有活动句柄的两个子进程在退出前执行本地清理", async () => {
	const directory = temporary();
	const { supervisor } = setup("guarded", directory, {
		host: { entry: childEntry, args: () => ["guarded", directory] },
	});
	await supervisor.start();
	const children = [supervisor.current("host")!, supervisor.current("worker")!];
	const dead = Promise.all(children.map(({ child }) => once(child, "exit")));
	children[0].child.disconnect();
	await dead;
	for (const { child, role } of children) {
		expect(child.exitCode).toBe(0);
		expect(readFileSync(join(directory, role), "utf8")).toBe(String(child.pid));
	}
});

it("父进程硬退出，两个持有活动句柄的子进程均退出并交还写锁", async () => {
	const directory = temporary();
	const parent = fork(childEntry, ["parent", directory], {
		execArgv: [],
		stdio: ["ignore", "ignore", "inherit", "ipc"],
		env: { SystemRoot: process.env.SystemRoot },
	});
	const dead = once(parent, "exit");
	onTestFinished(async () => {
		if (parent.exitCode === null && parent.signalCode === null) parent.kill("SIGKILL");
		await dead;
	});
	const pids: unknown = (await once(parent, "message"))[0];
	if (!Array.isArray(pids) || pids.length !== 2 || !pids.every((pid) => Number.isSafeInteger(pid) && pid > 0)) {
		throw new Error("Invalid test process identifiers");
	}
	const lock = new DatabaseSync(join(directory, "lease.sqlite"));
	onTestFinished(() => lock.close());
	expect(() => lock.exec("BEGIN IMMEDIATE")).toThrow(/locked/);
	parent.kill("SIGKILL");
	await dead;
	for (const pid of pids) {
		await expect
			.poll(
				() => {
					try {
						process.kill(pid, 0);
						return "alive";
					} catch (error) {
						return (error as NodeJS.ErrnoException).code;
					}
				},
				{ timeout: 5_000 },
			)
			.toBe("ESRCH");
	}
	// Windows 上 PID 消失可早于文件锁释放。只在探针里限时等实际授锁，不以进程消失代替写权证明。
	lock.exec("PRAGMA busy_timeout = 1000");
	expect(() => lock.exec("BEGIN IMMEDIATE; ROLLBACK")).not.toThrow();
}, 15_000);
