import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { RuntimeHost } from "@tengen/runtime-core";
import { FileConversationRepository } from "@tengen/runtime-node/conversation";
import {
	createDurableProcesses,
	createMixedSessionDirectory,
	type DurableApproval,
} from "@tengen/runtime-node/durable";
import {
	isDurableFamilyReserved,
	listDurableSessions,
	readDurableHistory,
	verifyDurableFamilyBackup,
} from "@tengen/runtime-pi-durable";
import { expect, it, onTestFinished } from "vitest";
import { processEntry, scopeFor } from "./process-entry.js";
import { sampleProcesses } from "./process-sample.js";

async function fixture(allow = true) {
	const cwd = await mkdtemp(join(import.meta.dirname, ".process-"));
	const scope = scopeFor(cwd);
	const entry = { entry: processEntry, args: () => [cwd] };
	let notify!: (id: string) => void;
	const parked = new Promise<string>((resolve) => {
		notify = resolve;
	});
	const waiting = new Map<string, { item: DurableApproval; epoch: number }>();
	let approvals = 0;
	const group = createDurableProcesses({
		scope,
		worker: entry,
		host: entry,
		interactions: {
			"approval.request"(item, context) {
				waiting.set(item.approvalId, { item, epoch: context.epoch });
				approvals++;
				return { accepted: true };
			},
			async interaction({ interactionId, question }) {
				const approval = waiting.get(interactionId);
				if (question === "ready" && approval) {
					waiting.delete(interactionId);
					await group.resolveApproval(approval.item, allow, approval.epoch);
				}
				if (question === "parked") notify(interactionId);
				return { interactionId, answer: "ack" };
			},
		},
	});
	let host = new RuntimeHost({ sessionBackend: group.backend });
	onTestFinished(async () => {
		try {
			await host.close();
		} finally {
			try {
				await group.close();
			} finally {
				await rm(cwd, { recursive: true, force: true });
			}
		}
	});
	await writeFile(join(cwd, "sample"), "verified sample");
	await group.start();
	async function open(sessionPath?: string) {
		return host.createConversation({ cwd, sessionId: scope.family, sessionPath, executionMode: "sandbox" });
	}
	async function recover(role: "worker" | "host", path: string) {
		await host.close();
		await group.restart(role);
		host = new RuntimeHost({ sessionBackend: group.backend });
		return open(path);
	}
	return {
		cwd,
		group,
		open,
		recover,
		parked,
		approvals: () => approvals,
		read: (name: string) => readFile(join(cwd, name), "utf8"),
		continue: () => host.continue(scope.family),
		queue: () => host.getQueueState(scope.family),
		resume: () => host.resumeQueue(scope.family),
	};
}

it("十轮 1 KiB 回复后首个增量仍可见，第十一轮取消并换代后不重发", async () => {
	const result = await sampleProcesses();
	expect(result.calls).toBe(11);
	expect(result.growthBytes).toBeGreaterThan(0);
}, 30000);

it("增量耗尽观察窗口后，单轮流仍交付一次完整助手消息及终态", async () => {
	const f = await fixture();
	const session = await f.open();
	const output: unknown[] = [];
	const terminal: string[] = [];
	for await (const event of session.stream("sample-turn-flood")) {
		if (event.type === "conversation.message.appended" && event.message.role === "assistant")
			output.push(event.message.content);
		if (event.type === "session.lifecycle" && event.phase === "agent_end") terminal.push(event.phase);
	}
	expect(output).toEqual([[{ type: "text", text: "A".repeat(128) }]]);
	expect(terminal).toEqual(["agent_end"]);
}, 30000);

it("单轮流在退出前交付已提交消息和唯一 agent_end", async () => {
	const f = await fixture();
	const session = await f.open();
	const phases: string[] = [];
	for await (const event of session.stream({ messageId: "stream", text: "hello" })) {
		if (event.type === "session.lifecycle") phases.push(event.phase);
		if (event.type === "conversation.message.appended") phases.push(event.message.role);
	}
	expect(phases.filter((phase) => ["agent_start", "user", "assistant", "agent_end"].includes(phase))).toEqual([
		"agent_start",
		"user",
		"assistant",
		"agent_end",
	]);
}, 30000);

it("控制端只代理 Session；关闭重开后读原历史，同 ID 重提不再请求 Host 模型", async () => {
	const f = await fixture();
	const session = await f.open();
	const events: string[] = [];
	session.subscribe((event) => events.push(event.type));
	const input = { messageId: "user-1", text: "hello" };
	expect(await session.prompt(input)).toMatchObject({ status: "completed" });
	expect(session.readHistory()).toHaveLength(2);
	expect(JSON.stringify(session.readDocument())).not.toContain("host-only-value");
	await expect(readDurableHistory(join(f.cwd, "sessions"), "family", session.sessionPath!)).rejects.toThrow();
	await expect.poll(() => events).toContain("conversation.turn.completed");
	const next = await f.recover("worker", session.sessionPath!);
	expect(next.readHistory()).toHaveLength(2);
	expect(await next.prompt(input)).toMatchObject({ status: "completed" });
	expect(await f.read("calls")).toBe("user\n");
}, 30000);

it.each(["worker", "host"] as const)(
	"持久挂起后强杀 %s，凭原收据恢复或阻断，绝不二次派发",
	async (role) => {
		const f = await fixture();
		const session = await f.open();
		const path = session.sessionPath!;
		const input = {
			text: "inspect",
			messageId: "original",
			attachments: [{ kind: "file" as const, path: join(f.cwd, "sample") }],
		};
		const pending = session.prompt(input).then(
			(result) => result.status,
			() => "disconnected",
		);
		const operation = await Promise.race([
			f.parked,
			pending.then((result) => {
				throw new Error(`Unexpected early outcome: ${result}`);
			}),
		]);
		await writeFile(join(f.cwd, "sample"), "changed after dispatch");
		const child = f.group.current(role)!.child;
		const exit = once(child, "exit");
		child.kill("SIGKILL");
		await exit;
		expect(await pending).not.toBe("completed");
		expect(f.approvals()).toBe(1);
		if (role === "host") {
			const recovery = await f.recover(role, path);
			// 失去 Host 后 Worker 收尾会留下中断历史；历史可读并不意味着允许继续推理。
			expect(recovery.readHistory().at(-1)).toMatchObject({
				message: { role: "toolResult", toolCallId: "original", isError: true },
			});
			const epoch = f.group.current("worker")!.epoch;
			await expect(f.group.reconcile(epoch - 1)).rejects.toThrow("Retired");
			expect(await f.group.reconcile(epoch)).toEqual({ operationId: operation, status: "unknown" });
			await expect(f.group.reconcile(epoch, { operationId: operation, status: "succeeded" })).rejects.toThrow();
			await expect(f.continue()).rejects.toThrow();
			await expect(recovery.prompt({ messageId: "after", text: "after" })).rejects.toThrow();
			expect(await f.read("calls")).toBe("user\n");
			await writeFile(join(f.cwd, "external-receipt"), operation);
			expect(await f.group.reconcile(epoch)).toMatchObject({
				operationId: operation,
				status: "succeeded",
				output: "verified sample",
			});
			await expect(f.group.reconcile(epoch, { operationId: "another", status: "succeeded" })).rejects.toThrow();
			await expect(f.group.reconcile(epoch, { operationId: operation, status: "failed" })).rejects.toThrow();
			await expect(f.continue()).rejects.toThrow();
			await f.group.reconcile(epoch, { operationId: operation, status: "succeeded" });
			expect(await f.group.reconcile(epoch)).toBeUndefined();
			expect(recovery.readHistory().at(-1)).toMatchObject({ message: { role: "toolResult", isError: true } });
			expect(await recovery.prompt({ messageId: "verified", text: "after" })).toMatchObject({
				status: "queued",
				pendingCount: 1,
			});
			expect(f.queue().paused).toBe(true);
			expect(await f.read("calls")).toBe("user\n");
			await f.resume();
			await expect
				.poll(() => recovery.readHistory().at(-1))
				.toMatchObject({ message: { role: "assistant", stopReason: "stop" } });
			expect(await f.read("calls")).toBe("user\nuser\n");
		} else {
			const next = await f.recover(role, path);
			const reply = await next.prompt(input);
			if (reply.status === "cancelled") await f.continue();
			expect(JSON.stringify(next.readDocument())).toContain(input.attachments[0].path.replaceAll("\\", "\\\\"));
			expect(
				next.readHistory().filter((row) => row.type === "message" && row.message.role === "toolResult"),
			).toHaveLength(1);
			expect(JSON.stringify(next.readHistory().at(-1))).toContain("verified sample");
			expect(await f.read("calls")).toBe("user\ntoolResult\n");
		}
		expect(await f.read("effects")).toBe(`${operation}\n`);
	},
	30000,
);

it("控制进程在派发到 Worker 后强退，同 ID 不能由回退实例重新创建", async () => {
	const cwd = await mkdtemp(join(import.meta.dirname, ".process-"));
	const directory = join(cwd, "sessions");
	await mkdir(directory);
	const child = fork(processEntry, [cwd], {
		execArgv: [],
		env: { SystemRoot: process.env.SystemRoot, TENGEN_DURABLE_ROLE: "reserving-control" },
		silent: true,
	});
	const exit = once(child, "exit");
	onTestFinished(async () => {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		await exit;
		await rm(cwd, { recursive: true, force: true });
	});
	const calls: string[] = [];
	const backend = {
		async createAssembly() {
			calls.push("issued");
			throw new Error("Duplicate creation");
		},
	};
	const mixed = createMixedSessionDirectory({
		directory,
		cwd,
		newSessions: "kernel",
		listDurable: listDurableSessions,
		isDurableFamilyReserved,
		readDurable: (row) => readDurableHistory(directory, row.id, row.path),
		durable: backend,
		kernel: backend,
	});
	const input = { sessionId: "family", cwd, executionMode: "sandbox" as const, getSessionId: () => "family" };
	expect((await once(child, "message", { signal: AbortSignal.timeout(10000) }))[0]).toBe("dispatched");
	await expect(mixed.backend.createAssembly(input)).rejects.toMatchObject({ code: "EEXIST" });
	child.kill("SIGKILL");
	await exit;
	await expect(mixed.backend.createAssembly(input)).rejects.toMatchObject({ code: "EEXIST" });
	expect(calls).toEqual([]);
	expect(await mixed.catalog.listSessions(cwd)).toEqual([]);
}, 20000);

it("回退新建默认值不改变历史归属；混合目录离线读取、整库还原验证均不调用模型", async () => {
	const { cwd, group, read } = await fixture();
	const directory = join(cwd, "sessions");
	await mkdir(directory);
	const repo = new FileConversationRepository({ rootDir: directory });
	await repo.create({ sessionId: "native", createdAt: 1, cwd });
	const native = repo.resolveConversationPath("native");
	await repo.close();
	const old = await readFile(native);
	const selected: string[] = [];
	function mixed(newSessions: "kernel" | "durable") {
		return createMixedSessionDirectory({
			directory,
			cwd,
			newSessions,
			durable: group.backend,
			kernel: {
				async createAssembly(request) {
					selected.push(request.sessionId!);
					throw new Error("Kernel unavailable");
				},
			},
			listDurable: listDurableSessions,
			isDurableFamilyReserved,
			readDurable: (row) => readDurableHistory(directory, row.id, row.path),
		});
	}
	const input = { cwd, sessionId: "family", executionMode: "sandbox" as const };
	const first = new RuntimeHost({ sessionBackend: mixed("durable").backend });
	const path = await (async () => {
		try {
			const session = await first.createConversation(input);
			await session.prompt({ messageId: "one", text: "first" });
			return session.sessionPath!;
		} finally {
			await first.close();
		}
	})();
	const previous = mixed("kernel");
	expect((await previous.catalog.listSessions(cwd)).map((row) => row.id).sort()).toEqual(["family", "native"]);
	expect(await previous.readHistory(path)).toHaveLength(2);
	expect(await previous.readHistory(native)).toEqual([]);
	await verifyDurableFamilyBackup(directory, "family", path);
	expect(await read("calls")).toBe("user\n");
	await group.restart("worker");
	const second = new RuntimeHost({ sessionBackend: previous.backend });
	try {
		const session = await second.createConversation({ ...input, sessionPath: path });
		expect(session.readHistory()).toHaveLength(2);
		await session.prompt({ messageId: "two", text: "second" });
	} finally {
		await second.close();
	}
	expect(await previous.readHistory(path)).toHaveLength(4);
	expect(selected).toEqual([]);
	await expect(
		previous.backend.createAssembly({ ...input, sessionId: "another", getSessionId: () => undefined }),
	).rejects.toThrow("Kernel unavailable");
	expect(selected).toEqual(["another"]);
	expect(await readFile(native)).toEqual(old);
	expect(await read("calls")).toBe("user\nuser\n");
}, 30000);

it("拒绝原参数审批没有物理效果，历史保留失败结果", async () => {
	const f = await fixture(false);
	const session = await f.open();
	await session.prompt({ text: "inspect", messageId: "deny" });
	expect(f.approvals()).toBe(1);
	await expect(f.read("effects")).rejects.toMatchObject({ code: "ENOENT" });
	expect(session.readHistory()).toContainEqual(
		expect.objectContaining({ message: expect.objectContaining({ role: "toolResult", isError: true }) }),
	);
}, 30000);
