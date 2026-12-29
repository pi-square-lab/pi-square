import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { RuntimeHost } from "@pi-square/runtime-core";
import { FileConversationRepository } from "@pi-square/runtime-node/conversation";
import { createDurableProcesses, createDurableSessionDirectory } from "@pi-square/runtime-node/durable";
import {
	isDurableFamilyReserved,
	listDurableSessions,
	prepareDurableDirectory,
	readDurableHistory,
	verifyDurableFamilyBackup,
} from "@pi-square/runtime-pi-durable";
import { expect, it, onTestFinished } from "vitest";
import { processEntry, scopeFor } from "./process-entry.js";
import { sampleProcesses } from "./process-sample.js";

async function fixture(allow: boolean | "deferred" = true, port?: number) {
	const cwd = await mkdtemp(join(import.meta.dirname, ".process-"));
	const scope = scopeFor(cwd);
	const entry = { entry: processEntry, args: () => [cwd] };
	let notify!: (id: string) => void;
	const parked = new Promise<string>((resolve) => {
		notify = resolve;
	});
	const approvalsDone: Promise<unknown>[] = [];
	let approvals = 0;
	let show!: (confirm: () => Promise<unknown>) => void;
	const waiting = new Promise<() => Promise<unknown>>((resolve) => {
		show = resolve;
	});
	let dismiss!: () => void;
	const retired = new Promise<void>((resolve) => {
		dismiss = resolve;
	});
	const group = createDurableProcesses({
		scope,
		resolveScope: (family) => (/^(family|close-failure|shared-\d+)$/.test(family) ? { ...scope, family } : undefined),
		worker: entry,
		host: port ? { entry: processEntry, args: () => [cwd, String(port)] } : entry,
		interactions: {
			"approval.retire"() {
				dismiss();
				return { accepted: true };
			},
			"approval.request"(item, context) {
				const confirm = () => group.resolveApproval(item, allow !== false, context.epoch, context.family);
				if (allow === "deferred") setImmediate(() => show(confirm));
				else approvalsDone.push(new Promise<void>((resolve) => setImmediate(resolve)).then(confirm));
				approvals++;
				return { accepted: true };
			},
			async interaction({ interactionId, question }) {
				if (question === "parked") notify(interactionId);
				return { interactionId, answer: "ack" };
			},
		},
	});
	let host = new RuntimeHost({ sessionBackend: group.backend });
	onTestFinished(async () => {
		try {
			await host.close();
			await Promise.all(approvalsDone);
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
		openFamily: (sessionId: string, sessionPath?: string) =>
			host.createConversation({ cwd, sessionId, sessionPath, executionMode: "sandbox" }),
		recover,
		parked,
		waiting,
		retired,
		approvals: () => approvals,
		read: (name: string) => readFile(join(cwd, name), "utf8"),
		continue: () => host.continue(scope.family),
		queue: () => host.getQueueState(scope.family),
		resume: () => host.resumeQueue(scope.family),
	};
}

it("Host 经模型网络请求本机 Responses 流，控制视图不含凭证或端点，重提不再联网", async () => {
	let hits = 0;
	const server = createServer((request, response) => {
		request.resume();
		if (request.url !== "/v1/responses" || request.headers.authorization !== "Bearer host-only-value") {
			response.writeHead(403).end();
			return;
		}
		hits++;
		response.writeHead(200, { "Content-Type": "text/event-stream" });
		const item = { type: "message", id: "message", role: "assistant" };
		const part = { type: "output_text", text: "", annotations: [] };
		const events = [
			{ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
			{ type: "response.content_part.added", output_index: 0, part },
			{ type: "response.output_text.delta", output_index: 0, delta: "loopback-response" },
			{
				type: "response.output_item.done",
				output_index: 0,
				item: { ...item, status: "completed", content: [{ ...part, text: "loopback-response" }] },
			},
			{
				type: "response.completed",
				response: {
					id: "response",
					object: "response",
					status: "completed",
					output: [],
					usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
				},
			},
		];
		for (const event of events) response.write(`data: ${JSON.stringify(event)}\n\n`);
		response.end("data: [DONE]\n\n");
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	onTestFinished(() => {
		server.close();
		server.closeAllConnections();
	});
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Missing TCP endpoint");
	const f = await fixture(true, address.port);
	const session = await f.open();
	const input = { text: "network", messageId: "one" };
	expect((await session.prompt(input)).status).toBe("completed");
	await session.prompt(input);
	const history = JSON.stringify(session.readHistory());
	expect(history).toContain("loopback-response");
	expect(history).not.toMatch(/host-only-value|127\.0\.0\.1/);
	expect(hits).toBe(1);
}, 30000);

it("审批未决时中止，迟到批准失效，同一会话仍可用", async () => {
	const f = await fixture("deferred");
	const session = await f.open();
	const prompt = session.prompt("publish_sample");
	const confirm = await f.waiting;
	const [result] = await Promise.all([prompt, session.abort()]);
	expect(result.status).toBe("cancelled");
	await f.retired;
	await expect(confirm()).rejects.toMatchObject({ code: "forbidden" });
	await expect(f.read("published")).rejects.toMatchObject({ code: "ENOENT" });
	const epoch = f.group.current("worker")!.epoch;
	const original = await f.group.reconcile(epoch);
	expect(original?.status).toBe("cancelled");
	await f.group.reconcile(epoch, { operationId: original!.operationId, status: "cancelled" });
	expect((await session.prompt("next")).status).toBe("queued");
	await f.resume();
	await expect
		.poll(() => session.readHistory().at(-1))
		.toMatchObject({ message: { role: "assistant", stopReason: "stop" } });
}, 30000);

it("同一对进程打开二十族；并行交付、独立中止、同代重开和身份拒绝互不影响", async () => {
	const f = await fixture();
	const pids = () => [f.group.current("host")?.child.pid, f.group.current("worker")?.child.pid];
	const before = pids();
	const sessions = await Promise.all(Array.from({ length: 20 }, (_, i) => f.openFamily(`shared-${i}`)));
	const [first, second] = sessions;
	let partial!: () => void;
	const started = new Promise<void>((r) => {
		partial = r;
	});
	first.subscribe((event) => {
		if (event.channel === "assistant" && event.type === "text_delta") partial();
	});
	const pending = first.prompt("sample-turn-cancel");
	await started;
	expect((await second.prompt("second-only")).status).toBe("completed");
	await first.abort();
	expect((await pending).status).toBe("cancelled");
	expect(JSON.stringify(first.readHistory())).not.toContain("second-only");
	const original = second.sessionPath!;
	await second.dispose();
	const reopened = await f.openFamily("shared-1", original);
	expect(JSON.stringify(reopened.readHistory())).toContain("second-only");
	expect(JSON.stringify(reopened.readHistory())).not.toContain("sample-turn-cancel");
	await expect(async () => second.abort()).rejects.toThrow();
	await expect(f.openFamily("untrusted")).rejects.toThrow();
	await expect(f.openFamily("shared-666")).rejects.toThrow();
	expect((await reopened.prompt("continue")).status).toBe("completed");
	expect(pids()).toEqual(before);
	await Promise.all([first, reopened, ...sessions.slice(2)].map((s) => s.dispose()));
	expect((await listDurableSessions(join(f.cwd, "sessions"))).length).toBe(20);
}, 60000);

it("控制端配置的目录与 Worker 存储不符时禁止在另一根创建历史", async () => {
	const f = await fixture();
	const sessionDir = join(f.cwd, "other");
	await mkdir(sessionDir);
	await expect(
		f.group.backend.createAssembly({
			sessionId: "family",
			cwd: f.cwd,
			sessionDir,
			executionMode: "sandbox",
			getSessionId: () => "family",
		}),
	).rejects.toThrow();
	await expect(isDurableFamilyReserved(join(f.cwd, "sessions"), "family")).rejects.toMatchObject({ code: "ENOENT" });
}, 30000);

it("关闭失败不能提前交锁，重试成功后可在同一进程再次打开", async () => {
	const f = await fixture();
	const original = await f.openFamily("close-failure");
	const path = original.sessionPath!;
	await original.prompt("before-close");
	await expect(original.dispose()).rejects.toThrow();
	await expect(readDurableHistory(join(f.cwd, "sessions"), "close-failure", path)).rejects.toThrow();
	await expect(original.dispose()).rejects.toThrow();
	await original.dispose();
	const fresh = await f.openFamily("close-failure", path);
	expect(JSON.stringify(fresh.readHistory())).toContain("before-close");
	await expect(fresh.dispose()).rejects.toThrow();
	await expect(fresh.dispose()).rejects.toThrow();
	await fresh.dispose();
}, 30000);

it("换代后可以新建另一族，不能因首次装配而覆盖原族收据", async () => {
	const f = await fixture();
	const first = await f.openFamily("shared-1");
	await first.prompt("publish_sample");
	const path = first.sessionPath;
	await first.dispose();
	await f.group.restart("worker");
	const next = await f.openFamily("shared-2");
	expect((await next.prompt("next")).status).toBe("completed");
	await next.dispose();
	await f.group.restart("host");
	const third = await f.openFamily("shared-3");
	expect((await third.prompt("third")).status).toBe("completed");
	expect(JSON.stringify((await f.openFamily("shared-1", path)).readHistory())).toContain("published");
	expect((await f.read("effects")).trim().split("\n")).toHaveLength(1);
}, 30000);

it("共享 Host 按族授权真实写入、前后台命令和 stdio MCP；重开不重新派发", async () => {
	const f = await fixture();
	const sessions = await Promise.all([2, 3, 4, 5].map((id) => f.openFamily(`shared-${id}`)));
	const commands = ["publish_sample", "foreground_sample", "background_sample", "probe_mcp"];
	const results = await Promise.all(sessions.map((s, i) => s.prompt({ messageId: "same-input", text: commands[i] })));
	expect(results.map((r) => r.status)).toEqual(commands.map(() => "completed"));
	expect(JSON.stringify(sessions[3].readHistory())).toContain("mcp-completed");
	expect(await f.read("published")).toBe("committed");
	expect(JSON.stringify(sessions[1].readHistory())).toContain("foreground-completed");
	expect(JSON.stringify(sessions[2].readHistory())).toContain("background-completed");
	const path = sessions[0].sessionPath!;
	await sessions[0].dispose();
	const reopened = await f.openFamily("shared-2", path);
	await reopened.prompt({ messageId: "same-input", text: commands[0] });
	expect(f.approvals()).toBe(4);
	expect((await f.read("effects")).trim().split("\n")).toHaveLength(4);
}, 30000);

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
	await prepareDurableDirectory(directory, true);
	const child = fork(processEntry, [cwd], {
		execArgv: [],
		env: { SystemRoot: process.env.SystemRoot, PI_SQUARE_DURABLE_ROLE: "reserving-control" },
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
	const directoryHost = createDurableSessionDirectory({
		directory,
		cwd,

		listDurable: listDurableSessions,
		isDurableFamilyReserved,
		readDurable: (row) => readDurableHistory(directory, row.id, row.path),
		durable: backend,
	});
	const input = { sessionId: "family", cwd, executionMode: "sandbox" as const, getSessionId: () => "family" };
	expect((await once(child, "message", { signal: AbortSignal.timeout(10000) }))[0]).toBe("dispatched");
	await expect(directoryHost.backend.createAssembly(input)).rejects.toMatchObject({ code: "EEXIST" });
	child.kill("SIGKILL");
	await exit;
	await expect(directoryHost.backend.createAssembly(input)).rejects.toMatchObject({ code: "EEXIST" });
	expect(calls).toEqual([]);
	expect(await directoryHost.catalog.listSessions(cwd)).toEqual([]);
}, 20000);

it("停止新建不改变历史归属；产品目录离线读取、整库还原验证均不调用模型", async () => {
	const { cwd, group, read } = await fixture();
	const directory = join(cwd, "sessions");
	await prepareDurableDirectory(directory, true);
	const repo = new FileConversationRepository({ rootDir: directory });
	await repo.create({ sessionId: "native", createdAt: 1, cwd });
	const native = repo.resolveConversationPath("native");
	await repo.close();
	const old = await readFile(native);
	const selected: string[] = [];
	function directoryHost(paused = false) {
		return createDurableSessionDirectory({
			directory,
			cwd,
			requireCreation(id) {
				if (paused) {
					selected.push(id);
					throw new Error("creation paused");
				}
			},
			durable: group.backend,
			activeFamilies: group.activeFamilies,
			listDurable: listDurableSessions,
			isDurableFamilyReserved,
			readDurable: (row) => readDurableHistory(directory, row.id, row.path),
		});
	}
	const input = { cwd, sessionId: "family", executionMode: "sandbox" as const };
	const first = new RuntimeHost({ sessionBackend: directoryHost().backend });
	const path = await (async () => {
		try {
			const session = await first.createConversation(input);
			await session.prompt({ messageId: "one", text: "first" });
			const live = directoryHost(true);
			expect(await live.readHistory(session.sessionPath!)).toEqual(session.readHistory());
			expect(await live.resolveDurable(session.sessionPath!)).toMatchObject({ id: "family", familyId: "family" });
			expect((await live.catalog.listSessions(cwd)).map((row) => row.id).sort()).toEqual(["family"]);
			return session.sessionPath!;
		} finally {
			await first.close();
		}
	})();
	const previous = directoryHost(true);
	expect((await previous.catalog.listSessions(cwd)).map((row) => row.id).sort()).toEqual(["family"]);
	expect(await previous.readHistory(path)).toHaveLength(2);
	const checks = await Promise.allSettled([native, path, native, path].map((file) => previous.access.resolve(file)));
	expect(checks.map((c) => (c.status === "fulfilled" ? c.value?.resume : c.status))).toEqual([
		"rejected",
		true,
		"rejected",
		true,
	]);
	await expect(previous.readHistory(native)).rejects.toThrow("Unowned");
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
	).rejects.toThrow("creation paused");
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
