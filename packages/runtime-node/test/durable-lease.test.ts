import { getEventListeners } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { RuntimeHost } from "@tengen/runtime-core";
import { expect, it, onTestFinished } from "vitest";
import { createDurableProcesses, createMixedSessionDirectory, type DurableProcessScope } from "../src/durable.js";
import { hidden, leaseEntry, read, registration, scopeFor, set } from "./support/durable-lease-child.js";

async function fixture(mode?: "large-view" | "history" | "extensions") {
	const scratch =
		mode === "extensions"
			? join(import.meta.dirname, "../../../.tmp/tengen2/extensions")
			: mode === "history"
				? join(import.meta.dirname, "../../../.tmp/tengen2/history-proxy")
				: import.meta.dirname;
	if (mode === "history" || mode === "extensions") mkdirSync(scratch, { recursive: true });
	const cwd = mkdtempSync(join(scratch, ".lease-"));
	const entry = { entry: leaseEntry, args: () => (mode ? [cwd, mode] : [cwd]) };
	const signals = new Map<string, AbortController>();
	function renew(family = "first") {
		const controller = new AbortController();
		signals.set(family, controller);
		return controller;
	}
	const first = renew();
	const second = renew("second");
	const requests: Readonly<DurableProcessScope>[] = [];
	const group = createDurableProcesses({
		scope: scopeFor(cwd, "first"),
		host: entry,
		worker: entry,
		resolveScope: (family) => scopeFor(cwd, family),
		sessionExtensions: ({ family }) => (mode === "extensions" && family === "first" ? registration : undefined),
		leaseSignal(scope: Readonly<DurableProcessScope>) {
			requests.push(scope);
			return signals.get(scope.family)!.signal;
		},
	});
	const runtime = new RuntimeHost({ sessionBackend: group.backend });
	onTestFinished(async () => {
		try {
			await group.terminate();
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});
	await group.start();
	const config = (sessionId: string) => ({
		cwd,
		sessionId,
		executionMode: "sandbox" as const,
		getSessionId: () => sessionId,
	});
	return {
		first,
		second,
		renew,
		group,
		runtime,
		cwd,
		requests,
		config,
		seen: (action: string) => existsSync(join(cwd, `first-${action}`)),
	};
}

it("异步扩展与内部输入只对本代登记的会话开放，迟订阅获得最新观察", async () => {
	const { group, runtime, config } = await fixture("extensions");
	await runtime.createConversation(config("first"));
	await runtime.createConversation(config("second"));
	const connection = group.hostConnection("first")!;
	expect(runtime.hasSessionExtension("first", read)).toBe(true);
	expect(runtime.hasSessionExtension("first", hidden)).toBe(false);
	expect(runtime.hasSessionExtension("second", read)).toBe(false);
	await expect(runtime.invokeSessionExtension("first", hidden, undefined)).rejects.toThrow();
	expect(() => runtime.invokeSessionExtensionSync("first", read, undefined)).toThrow();
	await expect(group.startInternalInput("second", connection)).rejects.toThrow();
	await expect(group.startInternalInput("second", group.hostConnection("second")!)).rejects.toThrow();
	const events: unknown[] = [];
	const subscribe = () =>
		runtime.subscribe("first", (event) => {
			if (event.type === "session.extension") events.push(event.payload);
		});
	const stop = subscribe();
	await expect(runtime.invokeSessionExtension("first", set, "")).rejects.toThrow();
	expect(await runtime.invokeSessionExtension("first", read, undefined)).toBe("initial");
	expect(await runtime.invokeSessionExtension("first", set, "task")).toBe("task");
	await group.startInternalInput("first", connection);
	stop();
	expect(events).toEqual(["initial", "task", "started:task"]);
	subscribe()();
	expect(events.at(-1)).toBe("started:task");
	expect(events).toHaveLength(4);
	await runtime.disposeSession("first");
	await runtime.createConversation(config("first"));
	await expect(group.startInternalInput("first", connection)).rejects.toThrow();
	expect(await runtime.invokeSessionExtension("first", read, undefined)).toBe("initial");
	await runtime.close();
	await group.close();
}, 20000);

it("历史树仅对声明支持的会话开放，跨段编辑、切支与删除保留父边和当前叶", async () => {
	const { first, group, runtime, config } = await fixture("history");
	const session = await runtime.createConversation(config("first"));
	const legacy = await runtime.createConversation(config("second"));
	await expect(legacy.switchBranch("other")).rejects.toThrow("Unsupported remote session port");
	expect(session.readDocument().activeLeafId).toBe("original");
	expect(session.readDocument().entries.at(-1)).toMatchObject({ id: "other", parentId: "root" });
	const original = session.readDocument();
	await expect(session.navigateForEdit("original")).resolves.toEqual({ text: "长".repeat(50000), cancelled: false });
	expect(session.readDocument().activeLeafId).toBe("root");
	expect(session.readDocument().entries).toBe(original.entries);
	const { entryId } = await session.appendBranchSummary("root", "分支摘要", { source: "fixture" }, false);
	expect(session.readDocument().activeLeafId).toBe(entryId);
	expect(session.readDocument().entries.at(-1)).toMatchObject({
		id: entryId,
		parentId: "root",
		summary: "分支摘要",
		details: { source: "fixture" },
		fromHook: false,
	});
	await expect(session.switchBranch("other")).resolves.toEqual({ leafId: "other" });
	expect(session.readMessages().at(-1)).toMatchObject({ content: "other" });
	expect(group.activeFamilies()[0].read("first", 1)).toMatchObject([{ message: { content: "other" } }]);
	await expect(session.replaceLastUserMessage("original")).rejects.toMatchObject({ code: "failed", source: "worker" });
	expect(session.readDocument().activeLeafId).toBe("other");
	await expect(session.deleteMessage("root")).resolves.toEqual({ leafId: "other" });
	expect(session.readDocument().entries.map((e) => [e.id, e.parentId])).toEqual([
		["original", null],
		["other", null],
		[entryId, null],
	]);
	await expect(session.replaceLastUserMessage("other")).resolves.toEqual({ leafId: null });
	expect(session.readDocument().activeLeafId).toBeNull();
	expect(session.readHistory()).toEqual([]);
	await session.appendBranchSummary(null, "新根");
	expect(session.readDocument().entries.at(-1)).toMatchObject({ parentId: null, summary: "新根" });
	expect(legacy.readDocument().activeLeafId).toBe("original");
	first.abort();
	await expect(session.deleteMessage("original")).rejects.toThrow();
	await runtime.close();
	await group.close();
}, 20000);

it("真实子进程重开超过原视图上限的历史，可读取尾页、续问并撤销", async () => {
	const { first, group, runtime, config } = await fixture("large-view");
	const initial = await runtime.createConversation(config("first"));
	const sessionPath = initial.sessionPath!;
	expect(initial.readHistory()).toHaveLength(72);
	await runtime.disposeSession("first");
	const reopened = await runtime.createConversation({ ...config("first"), sessionPath });
	const history = reopened.readHistory();
	expect(history).toHaveLength(72);
	expect(history[0]).toMatchObject({ message: { content: `0:${"长🌊".repeat(87500)}` } });
	const live = group.activeFamilies()[0];
	expect(live.read("first", 2)).toEqual(history.slice(-2));
	expect((await reopened.prompt("continue")).status).toBe("completed");
	first.abort();
	expect(() => live.read("first", 2)).toThrow();
	expect(() => reopened.readHistory()).toThrow();
	await runtime.close();
	await group.close();
}, 45000);

it("已撤权的绑定不挂接，挂接在途撤权可回收，重开后原信号不再影响同 ID", async () => {
	const { first, renew, group, config, seen, requests, cwd } = await fixture();
	const open = () => group.backend.createAssembly(config("first"));
	first.abort();
	await expect(open()).rejects.toThrow();
	expect(seen("attach")).toBe(false);
	const attaching = renew();
	const pending = open();
	attaching.abort();
	await expect(pending).rejects.toThrow();
	expect(seen("host-closed")).toBe(true);
	const old = renew();
	const initial = await open();
	await initial.lifecycle.dispose();
	expect(requests.every(Object.isFrozen)).toBe(true);
	expect(getEventListeners(old.signal, "abort")).toHaveLength(0);
	const fresh = renew();
	const reopened = await open();
	old.abort();
	expect(await reopened.corePorts.turnControl.prompt({ text: "hello" })).toMatchObject({ status: "completed" });
	expect(requests).toEqual(Array.from({ length: 4 }, () => scopeFor(cwd, "first")));
	await group.close();
	expect(getEventListeners(fresh.signal, "abort")).toHaveLength(0);
}, 20000);

it("共享宿主只撤销一族的静默模型流，未交锁前保留归属但不能读写，另一族继续执行", async () => {
	const { first, second, renew, group, runtime, config, seen, cwd } = await fixture();
	const pids = () => [group.current("host")?.child.pid, group.current("worker")?.child.pid];
	const original = pids();
	const a = await runtime.createConversation(config("first"));
	const b = await runtime.createConversation(config("second"));
	const path = a.sessionPath!;
	const other = b.sessionPath!;
	let scanning!: () => void;
	let resume!: () => void;
	const entered = new Promise<void>((resolve) => {
		scanning = resolve;
	});
	const paused = new Promise<void>((resolve) => {
		resume = resolve;
	});
	const mixed = createMixedSessionDirectory({
		cwd,
		directory: cwd,
		activeFamilies: group.activeFamilies,
		newSessions: "durable",
		durable: group.backend,
		kernel: {
			async createAssembly() {
				throw new Error("Unexpected Kernel");
			},
		},
		async listDurable(_, { activeFamilyPaths }) {
			expect(activeFamilyPaths).toEqual([path, other]);
			scanning();
			await paused;
			return [];
		},
		async readDurable() {
			throw new Error("Unexpected offline read");
		},
		isDurableFamilyReserved: async () => false,
	});
	const projection = group.activeFamilies()[0];
	let ready!: () => void;
	const running = new Promise<void>((resolve) => {
		ready = resolve;
	});
	a.subscribe((event) => {
		if (event.type === "session.lifecycle" && event.phase === "agent_start") ready();
	});
	const prompt = a.prompt("hold");
	const settled = Promise.allSettled([prompt]);
	await Promise.race([running, prompt]);
	const access = mixed.access.resolve(path);
	await Promise.race([entered, access]);
	first.abort();
	resume();
	expect(() => a.readHistory()).toThrow();
	expect(() => projection.read("first")).toThrow();
	await expect.poll(() => seen("cancelled")).toBe(true);
	expect((await settled)[0].status).toBe("rejected");
	expect(await mixed.catalog.ownsSession(path)).toBe(true);
	expect(await access).toEqual({
		readHistory: false,
		resume: false,
		rename: false,
		delete: false,
	});
	expect(await mixed.resolveDurable(path, { readOnly: true })).toMatchObject({ id: "first", firstMessage: "" });
	expect((await mixed.catalog.listSessions(cwd)).find((row) => row.path === path)?.firstMessage).toBe("");
	expect(group.activeFamilies()[0].rows[0].firstMessage).toBe("");
	await expect(mixed.resolveDurable(path)).rejects.toThrow();
	await expect(mixed.readHistory(path)).rejects.toThrow();
	expect(await mixed.access.resolve(other)).toMatchObject({ readHistory: true, resume: true });
	expect((await b.prompt("still live")).status).toBe("completed");
	await runtime.disposeSession("first");
	expect(seen("worker-closed") && seen("host-closed")).toBe(true);
	expect(group.activeFamilies().map((f) => f.rows[0].id)).toEqual(["second"]);
	renew();
	const reopened = await runtime.createConversation({ ...config("first"), sessionPath: path });
	expect((await reopened.prompt("new grant")).status).toBe("completed");
	expect(pids()).toEqual(original);
	expect(second.signal.aborted).toBe(false);
	await runtime.close();
	await group.close();
}, 20000);

it("订阅回调内撤权不会把同一帧交给旧监听器", async () => {
	const { first, group, config, renew } = await fixture();
	const assembly = await group.backend.createAssembly(config("first"));
	const { eventStream, turnControl } = assembly.corePorts;
	const events: string[] = [];
	eventStream.subscribe(() => first.abort());
	eventStream.subscribe((event) => events.push(event.type));
	const turn = turnControl.prompt({ text: "hold" });
	const result = Promise.allSettled([turn]);
	await expect.poll(() => first.signal.aborted).toBe(true);
	expect(events).toEqual([]);
	expect((await result)[0].status).toBe("rejected");
	expect(() => eventStream.subscribe(() => {})).toThrow();
	await assembly.lifecycle.dispose();
	const retiring = renew();
	const another = await group.backend.createAssembly(config("first"));
	const closing = another.lifecycle.dispose();
	retiring.abort();
	await closing;
	expect(group.activeFamilies()).toHaveLength(0);
}, 20000);
