import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { RuntimeHost } from "@pi-square/runtime-core";
import { expect, it, onTestFinished } from "vitest";
import { createDurableProcesses, type DurableChild } from "../src/durable.js";
import { leaseEntry, scopeFor } from "./support/durable-lease-child.js";

function fixture(workerCount = 2, withLease = true, mode = "pool") {
	const cwd = mkdtempSync(join(import.meta.dirname, ".lease-"));
	const signals = new Map<string, AbortController>();
	const entry = { entry: leaseEntry, args: () => [cwd, mode] };
	const group = createDurableProcesses({
		scope: scopeFor(cwd, "first"),
		host: entry,
		worker: entry,
		workerCount,
		storageFamily: (id) => (id === "branch" ? "family" : id),
		resolveScope: (family) => scopeFor(cwd, family),
		leaseSignal: !withLease
			? undefined
			: ({ family }) => {
					const grant = signals.get(family) ?? new AbortController();
					signals.set(family, grant);
					return grant.signal;
				},
	});
	const runtime = new RuntimeHost({ sessionBackend: group.backend });
	const config = (sessionId: string, sessionPath?: string) => ({
		cwd,
		sessionId,
		sessionPath,
		executionMode: "sandbox" as const,
		getSessionId: () => sessionId,
	});
	const pid = (family: string, role: string) => Number(readFileSync(join(cwd, `${family}-${role}`), "utf8"));
	onTestFinished(async () => {
		await group.terminate();
		rmSync(cwd, { force: true, recursive: true });
	});
	return { group, runtime, signals, cwd, pid, config };
}
function captureDiagnostics() {
	const records: unknown[] = [];
	const audit = channel("pi-square.runtime-node.durable");
	const listen = (entry: unknown) => records.push(entry);
	audit.subscribe(listen);
	onTestFinished(() => {
		audit.unsubscribe(listen);
	});
	return records;
}
const exited = ({ child }: DurableChild) => child.exitCode !== null || child.signalCode !== null;
async function kill({ child }: DurableChild) {
	const exit = once(child, "exit", { signal: AbortSignal.timeout(10000) });
	expect(child.kill("SIGKILL")).toBe(true);
	await exit;
}

it.each([0, 1.2, 9, Number.NaN])("拒绝不受支持的 Worker 数量 %i", (workerCount) => {
	const spec = { entry: leaseEntry };
	expect(() =>
		createDurableProcesses({ host: spec, worker: spec, scope: scopeFor("fixture", "first"), workerCount }),
	).toThrow("worker count");
});

it("共享一个 Host，跨槽独立路由：原库排他、强退重开、撤权和退出", async () => {
	const records = captureDiagnostics();
	const { group, runtime, signals, cwd, pid, config } = fixture();
	await group.start();
	const owner = group.current("host")!;
	const slot = group.workerIndex("family");
	const sibling = group.workerIndex("shared-1");
	expect(slot).not.toBe(sibling);
	expect(group.workerIndex("branch")).toBe(slot);
	const first = group.current("worker", slot)!;
	const second = group.current("worker", sibling)!;
	expect(new Set([owner.child.pid, first.child.pid, second.child.pid]).size).toBe(3);
	const a = await runtime.createConversation(config("family"));
	const b = await runtime.createConversation(config("shared-1"));
	expect(pid("family", "host")).toBe(owner.child.pid);
	expect(pid("shared-1", "host")).toBe(owner.child.pid);
	expect(pid("family", "worker")).toBe(first.child.pid);
	expect(pid("shared-1", "worker")).toBe(second.child.pid);
	expect(group.workerStatus().map((w) => w.bindings)).toEqual([1, 1]);
	await expect(group.backend.createAssembly(config("branch"))).rejects.toThrow("slot unavailable");
	expect(existsSync(join(cwd, "branch-attach"))).toBe(false);
	expect(records.at(-1)).toEqual({
		version: 1,
		event: "open_blocked",
		mode: "create",
		index: slot,
		epoch: first.epoch,
		reason: "occupied",
	});
	const path = a.sessionPath!;
	let ready!: () => void;
	const running = new Promise<void>((resolve) => {
		ready = resolve;
	});
	a.subscribe((event) => {
		if (event.type === "session.lifecycle" && event.phase === "agent_start") ready();
	});
	const prompt = a.prompt("hold");
	const failure = Promise.allSettled([prompt]);
	await Promise.race([running, prompt]);
	await kill(first);
	expect((await failure)[0].status).toBe("rejected");
	expect(group.workerStatus()[slot].ready).toBe(false);
	await expect(group.backend.createAssembly(config("family", path))).rejects.toThrow("Worker unavailable");
	expect(records.at(-1)).toEqual({
		version: 1,
		event: "open_blocked",
		mode: "resume",
		index: slot,
		epoch: first.epoch,
		reason: "not_ready",
	});
	expect((await b.prompt("still live")).status).toBe("completed");
	const restart = group.restart("worker", slot);
	expect(group.restart("worker", slot)).toBe(restart);
	expect(group.current("worker", sibling)).toBe(second);
	await restart;
	expect(group.current("host")).toBe(owner);
	expect(group.current("worker", sibling)).toBe(second);
	const replacement = group.current("worker", slot)!;
	expect(replacement.epoch).toBeGreaterThan(first.epoch);
	expect(replacement.epoch).not.toBe(second.epoch);
	expect(() => a.readHistory()).toThrow();
	await runtime.disposeSession("family");
	const reopened = await runtime.createConversation(config("family", path));
	expect(pid("family", "worker")).toBe(replacement.child.pid);
	expect((await reopened.prompt("reopened")).status).toBe("completed");
	await expect(group.reconcile(first.epoch, undefined, "family")).rejects.toThrow("Retired");
	signals.get("family")!.abort();
	await expect(reopened.prompt("retired")).rejects.toThrow();
	expect((await b.prompt("unaffected")).status).toBe("completed");
	await runtime.disposeSession("family");
	const branch = await runtime.createConversation(config("branch"));
	expect(pid("branch", "worker")).toBe(replacement.child.pid);
	expect((await branch.prompt("branch")).status).toBe("completed");
	await runtime.close();
	await group.close();
	expect([owner, first, second, replacement].every(exited)).toBe(true);
	const db = new DatabaseSync(path);
	try {
		db.exec("BEGIN IMMEDIATE");
		expect(db.prepare("SELECT COUNT(*) AS n FROM opens").get()?.n).toBe(3);
	} finally {
		db.close();
	}
}, 30000);

it("无单独撤权信号时，换代中的槽仍可识别归属且不阻断另一槽的目录", async () => {
	const { group, config } = fixture(2, false);
	await group.start();
	const a = await group.backend.createAssembly(config("family"));
	const b = await group.backend.createAssembly(config("shared-1"));
	const restart = group.restart("worker", group.workerIndex("family"));
	try {
		const active = group.activeFamilies();
		expect(active.find((f) => f.rows[0].id === "family")?.rows[0].firstMessage).toBe("");
		expect(active.find((f) => f.rows[0].id === "shared-1")?.read("shared-1")).toEqual([]);
	} finally {
		await restart;
	}
	await a.lifecycle.dispose();
	await b.lifecycle.dispose();
	const prior = [group.current("worker", 0)!, group.current("worker", 1)!];
	const swaps = [group.restart("worker", 0), group.restart("worker", 1)];
	await expect(group.restart("host")).rejects.toThrow("busy");
	await Promise.all(swaps);
	expect(prior.every(exited)).toBe(true);
	expect(group.workerStatus().every((slot) => slot.ready && slot.bindings === 0)).toBe(true);
	await group.close();
}, 30000);

it("IPC 失联不是死亡证明：旧写者持锁时仅保留归属，不重派也不阻塞其他槽", async () => {
	const { group, runtime, cwd, config } = fixture(2, true, "hold-lock");
	await group.start();
	const family = await runtime.createConversation(config("family"));
	const other = await runtime.createConversation(config("shared-1"));
	const index = group.workerIndex("family");
	const old = group.current("worker", index)!;
	const path = family.sessionPath!;
	old.child.disconnect();
	await expect.poll(() => existsSync(join(cwd, "family-disconnect"))).toBe(true);
	await expect.poll(() => existsSync(join(cwd, "family-host-closed"))).toBe(true);
	expect((await other.prompt("alive")).status).toBe("completed");
	const db = new DatabaseSync(path);
	try {
		expect(() => db.exec("BEGIN IMMEDIATE")).toThrow(/locked/);
	} finally {
		db.close();
	}
	expect(exited(old)).toBe(false);
	expect(group.activeFamilies().find((f) => f.rows[0].id === "family")?.rows[0].firstMessage).toBe("");
	const restarting = group.restart("worker", index);
	try {
		await expect(group.backend.createAssembly(config("branch"))).rejects.toThrow("Worker unavailable");
		expect(group.current("worker", index)).toBeUndefined();
	} finally {
		await kill(old);
		await restarting;
	}
	await runtime.disposeSession("family");
	const reopened = await runtime.createConversation(config("family", path));
	expect((await reopened.prompt("back")).status).toBe("completed");
	await runtime.close();
	await group.close();
}, 30000);

it("容量按共享 Host 计数，拒绝时不挂接也不转给其他 Worker", async () => {
	const records = captureDiagnostics();
	const { group, cwd, config } = fixture();
	await group.start();
	const open = (i: number) => group.backend.createAssembly(config(`shared-${i}`));
	const sessions = await Promise.all(Array.from({ length: 32 }, (_, i) => open(i)));
	await expect(open(32)).rejects.toThrow("slot unavailable");
	expect(records.at(-1)).toMatchObject({ event: "open_blocked", mode: "create", reason: "capacity" });
	expect(existsSync(join(cwd, "shared-32-attach"))).toBe(false);
	expect(group.workerStatus().reduce((n, item) => n + item.bindings, 0)).toBe(32);
	await sessions[0].lifecycle.dispose();
	await open(32);
	const children = [group.current("host")!, group.current("worker", 0)!, group.current("worker", 1)!];
	await group.close();
	expect(children.every(exited)).toBe(true);
}, 30000);

it("共享监督口高周转不挤占原写者交锁、批量回收和正常退出", async () => {
	const { group, config, runtime } = fixture();
	await group.start();
	const children = [group.current("host")!, group.current("worker", 0)!, group.current("worker", 1)!];
	const holder = await runtime.createConversation(config("family"));
	const path = holder.sessionPath!;
	const ids = Array.from({ length: 31 }, (_, i) => `shared-${i}`);
	// 保留一个写者；67 批其余槽位越过 4096 个普通请求键上限。
	for (let batch = 0; batch < 67; batch++) {
		const slots = await Promise.all(ids.map((id) => group.backend.createAssembly(config(id))));
		await Promise.all(slots.map((slot) => slot.lifecycle.dispose()));
		expect(group.activeFamilies().map((item) => item.rows[0].id)).toEqual(["family"]);
	}
	expect((await holder.prompt("still live")).status).toBe("completed");
	await holder.dispose();
	// 超过原累计上限后让两端同时拒绝整批未授权族，回滚不应耗尽释放与退出余量。
	const rejected = await Promise.allSettled(
		Array.from({ length: 32 }, (_, i) => group.backend.createAssembly(config(`unbound-${i}`))),
	);
	expect(rejected.every((r) => r.status === "rejected" && r.reason.code === "failed")).toBe(true);
	expect(group.workerStatus().map((w) => w.bindings)).toEqual([0, 0]);
	const reopened = await runtime.createConversation(config("family", path));
	await expect(holder.prompt("retired")).rejects.toThrow();
	expect((await reopened.prompt("after release")).status).toBe("completed");
	await runtime.close();
	expect(group.workerStatus().map((w) => w.bindings)).toEqual([0, 0]);
	await group.close();
	expect(children.map((c) => c.child.exitCode)).toEqual([0, 0, 0]);
	const db = new DatabaseSync(path);
	try {
		db.exec("BEGIN IMMEDIATE");
		expect(db.prepare("SELECT COUNT(*) AS n FROM opens").get()?.n).toBe(2);
	} finally {
		db.close();
	}
}, 60000);

it("Host 首次释放失败后按原租约重试，确认后新绑定可使用同一族", async () => {
	const { group, config, runtime } = fixture(1, true, "host-retry");
	await group.start();
	const session = await runtime.createConversation(config("first"));
	const path = session.sessionPath;
	await expect(session.dispose()).rejects.toThrow();
	expect(group.workerStatus()[0].bindings).toBe(1);
	await expect(group.backend.createAssembly(config("first", path))).rejects.toThrow("slot unavailable");
	await session.dispose();
	expect(group.workerStatus()[0].bindings).toBe(0);
	const fresh = await runtime.createConversation(config("first", path));
	expect((await fresh.prompt("fresh")).status).toBe("completed");
	await runtime.close();
	await group.close();
}, 15000);

it("打开路径不匹配且 Host 回滚失败，下次显式打开同族先确认原绑定释放", async () => {
	const { group, config, runtime, cwd } = fixture(1, true, "host-retry");
	await group.start();
	const worker = group.current("worker");
	const path = join(cwd, "first", "session.sqlite");
	await expect(runtime.createConversation(config("first", join(cwd, "wrong.sqlite")))).rejects.toThrow(
		"Session rollback failed",
	);
	expect(group.workerStatus()[0].bindings).toBe(1);
	expect(group.hostConnection("first")).toBeUndefined();
	expect(existsSync(join(cwd, "first-worker-closed"))).toBe(true);
	expect(existsSync(join(cwd, "first-host-closed"))).toBe(false);
	const session = await runtime.createConversation(config("first", path));
	expect(existsSync(join(cwd, "first-host-closed"))).toBe(true);
	expect(group.current("worker")).toBe(worker);
	expect(session.sessionPath).toBe(path);
	await expect(group.backend.createAssembly(config("first", join(cwd, "wrong.sqlite")))).rejects.toThrow(
		"slot unavailable",
	);
	expect((await session.prompt("after rollback")).status).toBe("completed");
	await runtime.close();
	expect(group.workerStatus()[0].bindings).toBe(0);
	await group.close();
}, 15000);

it("同族并发重开共用未交付租约的清理，只有一个请求可获得写者", async () => {
	const { group, config, cwd } = fixture(1, true, "host-retry");
	await group.start();
	const open = (path: string) => group.backend.createAssembly(config("first", path));
	await expect(open(join(cwd, "wrong.sqlite"))).rejects.toThrow("Session rollback failed");
	const path = join(cwd, "first", "session.sqlite");
	const results = await Promise.allSettled([open(path), open(path)]);
	const live = results.filter((result) => result.status === "fulfilled");
	expect(live).toHaveLength(1);
	expect(results.find((result) => result.status === "rejected")?.reason).toMatchObject({
		message: "Session slot unavailable",
	});
	expect(group.workerStatus()[0].bindings).toBe(1);
	await live[0].value.lifecycle.dispose();
	expect(group.workerStatus()[0].bindings).toBe(0);
	await group.close();
}, 15000);

it("Host 先退出时，仍持 SQLite 写锁的 Worker 必须保留脱敏归属直到退出", async () => {
	const { group, config, runtime, cwd } = fixture(1, true, "hold-lock");
	await group.start();
	const worker = group.current("worker")!;
	const session = await runtime.createConversation(config("family"));
	await kill(group.current("host")!);
	await expect.poll(() => existsSync(join(cwd, "family-disconnect"))).toBe(true);
	const db = new DatabaseSync(session.sessionPath!);
	try {
		expect(() => db.exec("BEGIN IMMEDIATE")).toThrow(/locked/);
		expect(group.activeFamilies()[0].rows[0]).toMatchObject({ id: "family", firstMessage: "" });
		expect(group.workerStatus()[0]).toMatchObject({ ready: false, bindings: 1 });
		await kill(worker);
		await group.close();
		expect(group.activeFamilies()).toEqual([]);
		db.exec("PRAGMA busy_timeout = 1000; BEGIN IMMEDIATE; ROLLBACK");
	} finally {
		db.close();
	}
	await runtime.close();
}, 15000);

it.each(["close", "terminate"] as const)(
	"Worker 异常退出且 Host 首次释放失败，%s 确认两端退出后不得残留旧绑定",
	async (shutdown) => {
		const { group, config, runtime, cwd } = fixture(1, true, "host-retry");
		await group.start();
		const host = group.current("host")!;
		const worker = group.current("worker")!;
		const session = await runtime.createConversation(config("first"));
		expect((await session.prompt("before exit")).status).toBe("completed");
		await kill(worker);
		await expect.poll(() => existsSync(join(cwd, "first-host-release-failed"))).toBe(true);
		expect(group.workerStatus()[0].bindings).toBe(1);
		expect(group.activeFamilies()[0].available()).toBe(false);
		await group[shutdown]();
		expect([worker, host].every(exited)).toBe(true);
		if (shutdown === "close") expect(existsSync(join(cwd, "first-host-closed"))).toBe(true);
		expect(group.workerStatus()[0].bindings).toBe(0);
		expect(group.activeFamilies()).toEqual([]);
		await runtime.close();
	},
	15000,
);

it("熔断与重启只影响目标 Worker，Host 退出退休全池", async () => {
	const { group } = fixture();
	await group.start();
	await expect(group.restart("worker", 2)).rejects.toThrow("Invalid durable slot");
	expect(Reflect.apply(group.current, group, ["worker", "host"]) === undefined).toBe(true);
	await expect(Reflect.apply(group.restart, group, ["unknown", 0])).rejects.toThrow("Invalid durable slot");
	for (let i = 0; i < 3; i++) await group.restart("worker", 0);
	await expect(group.restart("worker", 0)).rejects.toThrow("circuit open");
	const before = group.current("worker", 1)!;
	await group.restart("worker", 1);
	expect(exited(before)).toBe(true);
	const workers = [group.current("worker", 0)!, group.current("worker", 1)!];
	await kill(group.current("host")!);
	expect(group.workerStatus().every((item) => !item.ready)).toBe(true);
	await expect(group.restart("worker", 1)).rejects.toThrow("host unavailable");
	await group.restart("host");
	expect(workers.every(exited)).toBe(true);
	expect(group.workerStatus().every((item) => item.ready)).toBe(true);
	await group.close();
}, 30000);
