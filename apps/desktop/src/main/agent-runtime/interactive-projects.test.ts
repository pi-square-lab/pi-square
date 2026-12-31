import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { operationDigest } from "@pi-square/runtime-node/durable";
import { expect, it, onTestFinished } from "vitest";
import { DesktopRuntimeHost } from "./desktop-runtime-host.js";
import { entries, provider } from "./managed-model.fixture.js";
import { createManagedDesktopProject } from "./managed-project.js";

async function setup() {
	const { model, calls } = await provider(new Map(), new Map());
	const root = await mkdtemp(join(import.meta.dirname, ".interactive-"));
	const a = join(root, "a"),
		b = join(root, "b");
	await Promise.all([mkdir(a), mkdir(b)]);
	const hosts: DesktopRuntimeHost[] = [];
	function open() {
		const host = new DesktopRuntimeHost({
			attachInteractiveProject: () => {},
			decoratePromptRequest: async () => {
				throw new Error("Unexpected sibling context");
			},
		});
		hosts.push(host);
		return host;
	}
	onTestFinished(async () => {
		for (const host of hosts) await host.close();
		await rm(root, { recursive: true, force: true, maxRetries: 3 });
	});
	const selections: string[] = [];
	const leases = new Map<string, AbortController>();
	async function choose(cwd: string) {
		selections.push(cwd);
		const lease = new AbortController();
		leases.set(cwd, lease);
		const subject = operationDigest([cwd]);
		const family = operationDigest([subject, 0]);
		const project = createManagedDesktopProject({
			entries,
			directory: join(cwd, "sessions"),
			executionMode: "sandbox",
			model,
			leases: new Map([[family, lease.signal]]),
			useProxy: false,
			resolveCredential: async () => "isolated",
			scope: { family, subject, cwd, revision: "v1", agentId: "coding-agent" },
			interactiveTextFamilies: new Set([family]),
			desktopText: { projectFamilies: true, verify: () => lease.signal.throwIfAborted() },
		});
		await project.prepareDirectory(true);
		return project;
	}
	return { open, choose, selections, leases, calls, a, b };
}

async function create(host: DesktopRuntimeHost, cwd: string, sessionPath?: string) {
	const selected = await host.selectManagedDesktopSession(cwd, sessionPath)!("work");
	try {
		return await host.createSession({ cwd, sessionId: selected.id, executionMode: "sandbox", sessionPath });
	} finally {
		if ("release" in selected) selected.release?.();
	}
}

it("未绑定宿主取消后可重试，同项目并发合并，重新授权只释放原项目", async () => {
	const { open, choose, selections, leases, a, calls } = await setup();
	const host = open();
	await expect(host.createSession({ cwd: a })).rejects.toThrow();
	const prepare = () => host.prepareInteractiveProject(a, () => choose(a));
	await expect(host.prepareInteractiveProject(a, async () => undefined)).resolves.toEqual({ status: "cancelled" });
	await Promise.all([prepare(), prepare()]);
	expect(selections).toEqual([a]);
	const { sessionId } = await create(host, a);
	leases.get(a)!.abort();
	await expect(prepare()).resolves.toMatchObject({ status: "ready" });
	expect(selections).toEqual([a, a]);
	await expect(host.prompt(sessionId, { text: "late" })).rejects.toThrow();
	expect(calls).toEqual([]);
}, 60000);

it("确认中撤权不会发布目录，新申请可重试，仍在分配的会话不得被换租约", async () => {
	const { open, choose, a, leases, calls } = await setup();
	const host = open();
	const expired = await choose(a);
	leases.get(a)!.abort();
	await expect(host.prepareInteractiveProject(a, async () => expired)).resolves.toEqual({
		status: "blocked",
		reason: "authorization-revoked",
	});
	expect(await host.listProjects()).toEqual([]);
	const prepare = () => host.prepareInteractiveProject(a, () => choose(a));
	await expect(prepare()).resolves.toMatchObject({ status: "ready" });
	const pending = await host.selectManagedDesktopSession(a)!("coding");
	leases.get(a)!.abort();
	await expect(prepare()).resolves.toEqual({ status: "blocked", reason: "busy" });
	pending.release?.();
	await expect(prepare()).resolves.toMatchObject({ status: "ready" });
	expect(calls).toEqual([]);
}, 30000);

it("同一宿主按授权路由两个项目，交替追问不串历史，冷重开不重发", async () => {
	const { open, choose, a, b, calls } = await setup();
	const host = open();
	await host.prepareInteractiveProject(a, () => choose(a));
	const first = await create(host, a);
	await host.prompt(first.sessionId, { text: "private-A" });
	const path = host.getSessionPath(first.sessionId)!;
	await host.prepareInteractiveProject(b, () => choose(b));
	await expect(create(host, b, path)).rejects.toThrow();
	const second = await create(host, b);
	await host.prompt(second.sessionId, { text: "private-B" });
	await host.prompt(first.sessionId, { text: "again-A" });
	expect(calls[1]).not.toContain("private-A");
	expect(calls[2]).toContain("private-A");
	expect(calls[2]).not.toContain("private-B");
	expect(await host.listSessions(b)).not.toContainEqual(expect.objectContaining({ path }));
	await host.close();
	const next = open();
	expect(await next.listSessions(a)).toEqual([]);
	await next.prepareInteractiveProject(a, () => choose(a));
	expect(await next.listSessions(a)).toContainEqual(expect.objectContaining({ path }));
	const restored = await create(next, a, path);
	expect(next.getMessages(restored.sessionId).map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
	expect(calls).toHaveLength(3);
}, 60000);
