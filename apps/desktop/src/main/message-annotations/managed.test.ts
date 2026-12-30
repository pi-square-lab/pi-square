import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { DesktopRuntimeHost } from "../agent-runtime/desktop-runtime-host.js";
import { entries, provider } from "../agent-runtime/managed-model.fixture.js";
import { createManagedDesktopProject } from "../agent-runtime/managed-project.js";
import { getMessageAnnotationService } from "./host.js";
import { AnnotationStore } from "./store.js";

const active = vi.hoisted(() => ({ host: undefined as DesktopRuntimeHost | undefined }));
vi.mock("../runtime.js", () => ({ getSharedRuntime: () => active.host }));
vi.mock("../i18n/index.js", () => ({ mainT: (key: string) => key }));
vi.mock("../agent-runtime/host-services.js", () => ({
	getOrCreateSharedModelRuntime() {
		throw new Error("No direct model access");
	},
}));

it("逻辑分支批注经原授权独立续问，拒绝、取消与撤权均不影响主会话", async () => {
	const scratch = resolve(import.meta.dirname, "../../../../../.tmp/pi-square");
	await mkdir(scratch, { recursive: true });
	const home = await mkdtemp(join(scratch, "note-"));
	vi.stubEnv("PI_SQUARE_HOME", home);
	const cwd = join(home, "project");
	const directory = join(home, "sessions");
	await mkdir(cwd);
	const { calls, partial, held, model, disconnected } = await provider(new Map(), new Map());
	const lease = new AbortController();
	const pause = new AbortController();
	let allow = true;
	let credentials = 0;
	const events: string[] = [];
	let delayed: Promise<boolean> | undefined;
	let shown!: () => void;
	const confirmationShown = new Promise<void>((resolve) => {
		shown = resolve;
	});
	const confirm = async () => {
		events.push("approval");
		if (delayed) shown();
		return delayed ?? allow;
	};
	const project = createManagedDesktopProject({
		entries,
		directory,
		model,
		executionMode: "sandbox",
		useProxy: false,
		scope: { cwd, family: "seed", subject: "pi-square", agentId: "coding-agent", revision: "v1" },
		leases: new Map([["seed", lease.signal]]),
		interactiveTextFamilies: new Set(["seed"]),
		desktopText: { projectFamilies: true, verify: () => lease.signal.throwIfAborted(), confirmOperation: confirm },
		resolveCredential: async () => {
			credentials++;
			return "isolated";
		},
	});
	const runtime = new DesktopRuntimeHost({
		durable: { ...project, creationPaused: pause.signal },
		decoratePromptRequest: async (_, request) => request,
	});
	active.host = runtime;
	const service = getMessageAnnotationService();
	onTestFinished(async () => {
		service.dispose();
		await runtime.close();
		active.host = undefined;
		vi.unstubAllEnvs();
		await rm(home, { recursive: true, force: true, maxRetries: 3 });
	});
	const config = { cwd, executionMode: "sandbox" as const };
	const selected = await runtime.selectManagedDesktopSession(cwd)!();
	const { sessionId: parent } = await runtime.createSession({ ...config, sessionId: selected.id });
	selected.release?.();
	await runtime.prompt(parent, { text: "original" });
	const row = runtime.getFullHistory(parent)[0];
	if (row.type !== "message" || !row.entryId) throw new Error("Missing original entry");
	const parentPath = runtime.getSessionPath(parent)!;
	const { path } = await runtime.forkSession(parent, row.entryId);
	await runtime.disposeSession(parent);
	const { sessionId: id } = await runtime.createSession({ ...config, sessionPath: path });
	await runtime.prompt(id, { text: "hidden-later" });
	const before = runtime.getFullHistory(id);
	const input = { id: randomUUID(), quote: "original", entryId: row.entryId, question: "side-one" };
	const off = service.onChanged((event) => events.push(event.annotation.turns.at(-1)!.status));
	onTestFinished(off);
	const first = await service.ask(id, input);
	expect(first.turns[0]).toMatchObject({ status: "completed", answer: "result-3" });
	expect(events.slice(0, 2)).toEqual(["pending", "approval"]);
	expect(calls[2]).toContain("original");
	expect(calls[2]).not.toContain("hidden-later");
	expect(JSON.parse(calls[2]).tools ?? []).toEqual([]);
	await runtime.disposeSession(id);
	const visible = await runtime.listManagedSearchSessions(cwd);
	expect(visible.map((entry) => entry.path).sort()).toEqual([path, parentPath].sort());
	expect(JSON.stringify(visible)).not.toContain("side-one");
	await runtime.createSession({ ...config, sessionPath: parentPath });
	expect(await service.list(parent)).toEqual([]);
	await runtime.disposeSession(parent);
	await runtime.createSession({ ...config, sessionPath: path });
	expect(await service.list(id)).toEqual([first]);
	const next = await service.ask(id, { ...input, question: "side-two" });
	expect(next.turns.map((item) => item.answer)).toEqual(["result-3", "result-4"]);
	expect(calls[3]).toContain("side-one");
	expect(calls[3]).toContain("result-3");
	expect(calls[3]).toContain("side-two");
	expect(await service.list(id)).toEqual([next]);
	expect(next).not.toHaveProperty("requestKey");
	// 模拟 Pi 已提交，展示侧尚未来得及落回执；包括同文本但原键不匹配的情形。
	const store = new AnnotationStore();
	const [saved] = await store.read(path);
	const { familyPath } = runtime.captureManagedAnnotation(id)!;
	const lost = structuredClone(saved);
	lost.turns[1] = { ...lost.turns[1], status: "pending", answer: "" };
	const retry = { ...input, question: "side-two", retry: true };
	await store.put(path, { ...lost, requestKey: randomUUID() }, familyPath);
	expect((await service.ask(id, retry)).turns.at(-1)?.status).toBe("interrupted");
	await expect(service.ask(id, { ...input, question: "skip ahead" })).rejects.toThrow();
	await store.put(path, lost, familyPath);
	expect(await service.ask(id, retry)).toEqual(next);
	expect(calls).toHaveLength(4);
	expect(existsSync(path)).toBe(false);
	allow = false;
	const beforeDeny = credentials;
	const denied = await service.ask(id, { ...input, id: randomUUID(), question: "deny" });
	expect(denied.turns[0].status).toBe("failed");
	expect(credentials).toBe(beforeDeny);
	expect(calls).toHaveLength(4);
	allow = true;
	partial.set(5, () => undefined);
	const pending = service.ask(id, { ...input, question: "stop" });
	await expect.poll(() => calls.length, { timeout: 15000 }).toBe(5);
	service.cancel(id, input.id);
	expect((await pending).turns.at(-1)?.status).toBe("cancelled");
	await expect.poll(() => disconnected.has(5)).toBe(true);
	expect(runtime.getFullHistory(id)).toEqual(before);
	expect(events.filter((event) => event === "approval")).toHaveLength(6);
	const retried = await service.ask(id, { ...input, question: "stop", retry: true });
	expect(retried.turns).toHaveLength(3);
	expect(retried.turns[2]).toMatchObject({ status: "completed", answer: "result-6" });
	// 同一分支重开后的新租约不能接受旧窗口迟到的审批或未提交的活动态。
	let approve!: (allowed: boolean) => void;
	delayed = new Promise<boolean>((resolve) => {
		approve = resolve;
	});
	const stale = { ...input, id: randomUUID(), question: "stale approval" };
	const waiting = service.ask(id, stale);
	await confirmationShown;
	try {
		await runtime.disposeSession(id);
		await runtime.createSession({ ...config, sessionPath: path });
		const reopened = await service.list(id);
		expect(reopened.find((note) => note.id === stale.id)?.turns[0].status).toBe("interrupted");
	} finally {
		delayed = undefined;
		approve(true);
		await expect(waiting).rejects.toThrow();
	}
	expect(calls).toHaveLength(6);
	pause.abort();
	await expect(service.ask(id, { ...input, id: randomUUID() })).rejects.toThrow();
	held.add(7);
	const revoked = service.ask(id, { ...input, question: "revoke" });
	await expect.poll(() => calls.length, { timeout: 15000 }).toBe(7);
	lease.abort();
	await expect(revoked).rejects.toThrow();
	await expect.poll(() => disconnected.has(7)).toBe(true);
	await expect(service.list(id)).rejects.toThrow();
	expect(calls).toHaveLength(7);
}, 90_000);
