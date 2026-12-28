import { fork } from "node:child_process";
import { once } from "node:events";
import { describe, expect, it, onTestFinished } from "vitest";
import { createDurableIpc, createDurableLoopback, createDurablePeer, type DurableTransport } from "../durable.js";
import { fixture, trusted } from "./fixture.js";

const identity = { operationId: "op", taskId: "task", callId: "call", target: "target", digest: "a".repeat(64) };
const start = { ...identity, input: { item: 1 } };

function transport(kind: "loopback" | "ipc", mode: string): DurableTransport {
	if (kind === "loopback") {
		const [client, remote] = createDurableLoopback();
		const peer = fixture(remote, mode);
		onTestFinished(() => peer.close());
		return client;
	}
	const child = fork(new URL("./fixture.ts", import.meta.url), [mode], {
		execArgv: ["--import", "tsx"],
		env: { SystemRoot: process.env.SystemRoot },
		stdio: ["ignore", "ignore", "inherit", "ipc"],
	});
	const exited = once(child, "exit");
	onTestFinished(async () => {
		if (child.connected) child.disconnect();
		await exited;
		expect(child.exitCode).toBe(0);
	});
	return createDurableIpc(child);
}

it("提交 Hook 仅 Worker 可请求和取消，不承载程序或缓存键，不授予排空权限", async () => {
	const [a, b] = createDurableLoopback();
	const host = createDurablePeer({
		...trusted,
		role: "host",
		peer: "worker",
		transport: a,
		handlers: {
			"turn.hook": () => ({ contexts: ["hidden"] }),
			"turn.cancelHook": () => ({ accepted: true }),
		},
	});
	const worker = createDurablePeer({ ...trusted, role: "worker", peer: "host", transport: b });
	onTestFinished(() => host.close());
	await worker.connect();
	const ref = { turnId: "pi:turn:1", messageId: "record", submit: identity.digest };
	const item = { ...ref, prompt: "hello" };
	expect(await worker.request("turn.hook", item)).toEqual({ contexts: ["hidden"] });
	const forged = { ...item, program: "other" };
	await expect(worker.request("turn.hook", forged)).rejects.toMatchObject({ code: "invalid" });
	await expect(worker.request("turn.hook", item, { requestId: "key" })).rejects.toMatchObject({ code: "invalid" });
	await expect(host.request("turn.hook", item)).rejects.toMatchObject({ code: "forbidden" });
	await expect(worker.request("drain", {})).rejects.toMatchObject({ code: "forbidden" });
	await expect(host.request("turn.cancelHook", ref)).rejects.toMatchObject({ code: "forbidden" });
	expect(await worker.request("turn.cancelHook", ref)).toEqual({ accepted: true });
});

it("单轮材料只走无缓存数据帧，禁止自定键、额外路径、超限和排空后领取", async () => {
	const [a, b] = createDurableLoopback();
	let injection = "first";
	let activate: string[] | undefined;
	const control = createDurablePeer({
		...trusted,
		role: "control",
		peer: "host",
		transport: a,
		handlers: { "turn.resolve": () => (activate ? { injection, activate } : { injection }) },
	});
	const host = createDurablePeer({ ...trusted, role: "host", peer: "control", transport: b });
	onTestFinished(() => control.close());
	await host.connect();
	const ref = { revision: "v1", name: "review", turnId: "pi:turn:1", messageId: "first" };
	expect(await host.request("turn.resolve", ref)).toEqual({ injection: "first" });
	await expect(host.request("turn.resolve", ref, { requestId: "old" })).rejects.toMatchObject({ code: "invalid" });
	const bad = { ...ref, path: "other" };
	await expect(host.request("turn.resolve", bad)).rejects.toMatchObject({ code: "invalid" });
	await expect(control.request("turn.resolve", ref)).rejects.toMatchObject({ code: "forbidden" });
	activate = ["create_project_file"];
	expect(await host.request("turn.resolve", ref)).toEqual({ injection, activate });
	activate = ["duplicate", "duplicate"];
	await expect(host.request("turn.resolve", ref)).rejects.toMatchObject({ code: "invalid" });
	activate = Array.from({ length: 17 }, (_, i) => `tool_${i}`);
	await expect(host.request("turn.resolve", ref)).rejects.toMatchObject({ code: "invalid" });
	activate = undefined;
	injection = "文".repeat(24000);
	await expect(host.request("turn.resolve", ref)).rejects.toMatchObject({ code: "invalid" });
	await control.request("drain", {});
	await expect(host.request("turn.resolve", ref)).rejects.toMatchObject({ code: "not_ready" });
});

it("子任务经 Host 逐项确认；拒绝不发票据，排空后仍可撤回原申请", async () => {
	const [a, b] = createDurableLoopback();
	const [c, d] = createDurableLoopback();
	const task = {
		role: "analyst" as "analyst" | "reviewer" | "planner",
		turnId: "pi:turn:1",
		revision: "v1",
		taskId: "child:1",
		modelKey: "offline/local",
		summary: "摘".repeat(120),
		prompt: "文".repeat(4096),
		maxTokens: 2048,
	};
	const confirmed: (typeof task)[] = [];
	const control = createDurablePeer({
		...trusted,
		role: "control",
		peer: "host",
		transport: a,
		handlers: {
			"child.confirm": (request) => {
				confirmed.push(request);
				return { accepted: request.taskId === task.taskId };
			},
			"child.dismiss": ({ taskId }) => ({ accepted: taskId === task.taskId }),
		},
	});
	const host = createDurablePeer({ ...trusted, role: "host", peer: "control", transport: b });
	const service = createDurablePeer({
		...trusted,
		role: "host",
		peer: "worker",
		transport: c,
		handlers: {
			async "child.authorize"(request) {
				return (await host.request("child.confirm", request)).accepted ? { ticket: "issued" } : {};
			},
			"child.cancel": (request) => host.request("child.dismiss", request),
		},
	});
	const worker = createDurablePeer({ ...trusted, role: "worker", peer: "host", transport: d });
	onTestFinished(() => {
		control.close();
		service.close();
	});
	await Promise.all([host.connect(), worker.connect()]);
	await expect(worker.request("child.confirm", task)).rejects.toMatchObject({ code: "forbidden" });
	await expect(host.request("child.authorize", task)).rejects.toMatchObject({ code: "forbidden" });
	await expect(worker.request("child.authorize", task, { requestId: "reuse" })).rejects.toMatchObject({
		code: "invalid",
	});
	for (const extra of [
		{ summary: "" },
		{ summary: "x".repeat(121) },
		{ role: "arbitrary" },
		{ prior: [] },
		{ prior: [{ prompt: "question", answer: "" }] },
		{ prior: [{ prompt: "question", answer: "reply", history: "private" }] },
		{ prior: Array(5).fill({ prompt: "question", answer: "reply" }) },
		{ role: undefined },
		{ prompt: "" },
		{ prompt: "x".repeat(4097) },
		{ maxTokens: 0 },
		{ maxTokens: 1.5 },
		{ maxTokens: 2049 },
		{ ticket: "unissued" },
	]) {
		await expect(worker.request("child.authorize", { ...task, ...extra } as typeof task)).rejects.toMatchObject({
			code: "invalid",
		});
	}
	const refused = { ...task, taskId: "child:2", maxTokens: 1, prior: [{ prompt: "first", answer: "reply" }] };
	expect(await worker.request("child.authorize", task)).toEqual({ ticket: "issued" });
	expect(await worker.request("child.authorize", refused)).toEqual({});
	expect(confirmed).toEqual([task, refused]);
	await control.request("drain", {});
	await expect(host.request("child.confirm", task)).rejects.toMatchObject({ code: "not_ready" });
	await expect(worker.request("child.dismiss", { taskId: task.taskId })).rejects.toMatchObject({ code: "forbidden" });
	await expect(worker.request("child.cancel", task)).rejects.toMatchObject({ code: "invalid" });
	expect(await worker.request("child.cancel", { taskId: task.taskId })).toEqual({ accepted: true });
});

it("计划只由 Worker 经 Host 提交；严格校验决定、无缓存，排空后仅允许撤回", async () => {
	const [a, b] = createDurableLoopback();
	const [c, d] = createDurableLoopback();
	const review = { reviewId: "one" };
	const plan = { ...review, turnId: "pi:turn:1", revision: "v1", modelKey: "offline/local", plan: "第一版" };
	const control = createDurablePeer({
		...trusted,
		role: "control",
		peer: "host",
		transport: a,
		handlers: {
			"plan.review": ({ plan }) => {
				if (plan === "越界") return { decision: "revise", feedback: "x".repeat(20001) };
				if (plan === "超长") return { decision: "approve", plan: "x".repeat(200001) };
				if (plan === "混用") return { decision: "cancelled", plan };
				if (plan === "第一版") return { decision: "revise", feedback: "明确边界" };
				if (plan === "定稿") return { decision: "approve" };
				return { decision: "cancelled" };
			},
			"plan.dismiss": ({ reviewId }) => ({ accepted: reviewId === review.reviewId }),
		},
	});
	const host = createDurablePeer({ ...trusted, role: "host", peer: "control", transport: b });
	const service = createDurablePeer({
		...trusted,
		role: "host",
		peer: "worker",
		transport: c,
		handlers: {
			"plan.submit": (request) => host.request("plan.review", request),
			"plan.cancel": (request) => host.request("plan.dismiss", request),
		},
	});
	const worker = createDurablePeer({ ...trusted, role: "worker", peer: "host", transport: d });
	onTestFinished(() => {
		control.close();
		service.close();
	});
	await Promise.all([host.connect(), worker.connect()]);
	await expect(worker.request("plan.review", plan)).rejects.toMatchObject({ code: "forbidden" });
	await expect(host.request("plan.submit", plan)).rejects.toMatchObject({ code: "forbidden" });
	const key = { requestId: "cached" };
	await expect(worker.request("plan.submit", plan, key)).rejects.toMatchObject({ code: "invalid" });
	await expect(host.request("plan.review", plan, key)).rejects.toMatchObject({ code: "invalid" });
	await expect(worker.request("plan.cancel", review, key)).rejects.toMatchObject({ code: "invalid" });
	await expect(host.request("plan.dismiss", review, key)).rejects.toMatchObject({ code: "invalid" });
	for (const extra of [
		{ plan: "" },
		{ plan: " \n" },
		{ plan: "x".repeat(200001) },
		{ turnId: "invalid" },
		{ decision: "approve" },
	]) {
		await expect(worker.request("plan.submit", { ...plan, ...extra })).rejects.toMatchObject({ code: "invalid" });
	}
	for (const text of ["越界", "超长", "混用"]) {
		await expect(host.request("plan.review", { ...plan, plan: text })).rejects.toMatchObject({ code: "invalid" });
	}
	expect(await worker.request("plan.submit", plan)).toEqual({ decision: "revise", feedback: "明确边界" });
	expect(await worker.request("plan.submit", { ...plan, plan: "定稿" })).toEqual({ decision: "approve" });
	expect(await worker.request("plan.submit", { ...plan, plan: "关闭" })).toEqual({ decision: "cancelled" });
	await control.request("drain", {});
	await expect(host.request("plan.review", plan)).rejects.toMatchObject({ code: "not_ready" });
	await expect(worker.request("plan.cancel", plan)).rejects.toMatchObject({ code: "invalid" });
	expect(await worker.request("plan.cancel", review)).toEqual({ accepted: true });
	expect(await worker.request("plan.cancel", { reviewId: "other" })).toEqual({ accepted: false });
});

it("计划等待审批时关闭原连接，撤销处理器且不交付迟到的批准", async () => {
	const [a, b] = createDurableLoopback();
	let show!: (signal: AbortSignal) => void;
	let approve!: () => void;
	const shown = new Promise<AbortSignal>((resolve) => {
		show = resolve;
	});
	const approved = new Promise<{ decision: "approve" }>((resolve) => {
		approve = () => resolve({ decision: "approve" });
	});
	const control = createDurablePeer({
		...trusted,
		role: "control",
		peer: "host",
		transport: a,
		handlers: {
			"plan.review": (_, context) => {
				show(context.signal);
				return approved;
			},
		},
	});
	const host = createDurablePeer({ ...trusted, role: "host", peer: "control", transport: b });
	onTestFinished(() => {
		control.close();
		approve();
	});
	await host.connect();
	const review = host.request("plan.review", {
		turnId: "pi:turn:1",
		revision: "v1",
		modelKey: "offline/local",
		reviewId: "one",
		plan: "检查",
	});
	const signal = await shown;
	host.close();
	approve();
	await expect(review).rejects.toMatchObject({ code: "disconnected" });
	expect(signal.aborted).toBe(true);
});

it("一次性审批绑定 Host 核实的参数预览，不能换参、删减或重复批准", async () => {
	const [a, b] = createDurableLoopback();
	const control = createDurablePeer({
		...trusted,
		role: "control",
		peer: "host",
		transport: a,
		handlers: { "approval.request": () => ({ accepted: true }) },
	});
	const host = createDurablePeer({
		...trusted,
		role: "host",
		peer: "control",
		transport: b,
		validateApproval: () => true,
		handlers: { "approval.resolve": () => ({ accepted: true }) },
	});
	onTestFinished(() => control.close());
	await host.connect();
	const original = { ...identity, approvalId: "one", deadline: Date.now() + 30000, revision: "v1" };
	const item = { ...original, preview: '{"query":"示例"}' };
	expect(await host.request("approval.request", item)).toEqual({ accepted: true });
	const approve = (request: typeof original) => control.request("approval.resolve", { ...request, allowed: true });
	await expect(approve(original)).rejects.toMatchObject({ code: "forbidden" });
	const changed = { ...item, preview: "{}" };
	await expect(approve(changed)).rejects.toMatchObject({ code: "forbidden" });
	expect(await approve(item)).toEqual({ accepted: true });
	await expect(approve(item)).rejects.toMatchObject({ code: "forbidden" });
	await expect(
		host.request("approval.request", { ...original, approvalId: "large", preview: "x".repeat(4097) }),
	).rejects.toMatchObject({ code: "invalid" });
});

it("自动压缩预算按轮重新查询，拒绝错向、负数及排空后的请求", async () => {
	const [a, b] = createDurableLoopback();
	const [c, d] = createDurableLoopback();
	let reserveTokens = 120;
	const control = createDurablePeer({
		...trusted,
		role: "control",
		peer: "host",
		transport: a,
		handlers: { "turn.compressionPolicy": () => ({ budget: { reserveTokens, keepRecentTokens: 0 } }) },
	});
	const host = createDurablePeer({ ...trusted, role: "host", peer: "control", transport: b });
	const relay = createDurablePeer({
		...trusted,
		role: "host",
		peer: "worker",
		transport: c,
		handlers: { "turn.compression": (ref) => host.request("turn.compressionPolicy", ref) },
	});
	const worker = createDurablePeer({ ...trusted, role: "worker", peer: "host", transport: d });
	onTestFinished(() => {
		control.close();
		relay.close();
	});
	await Promise.all([host.connect(), worker.connect()]);
	const ref = { turnId: "pi:turn:1", modelKey: "local/offline", revision: "r" };
	expect((await worker.request("turn.compression", ref)).budget?.reserveTokens).toBe(120);
	reserveTokens = 0;
	expect((await worker.request("turn.compression", ref)).budget?.reserveTokens).toBe(0);
	await expect(worker.request("turn.compressionPolicy", ref)).rejects.toMatchObject({ code: "forbidden" });
	await expect(worker.request("turn.compression", { ...ref, turnId: "other" })).rejects.toMatchObject({
		code: "invalid",
	});
	reserveTokens = -1;
	await expect(host.request("turn.compressionPolicy", ref)).rejects.toMatchObject({ code: "invalid" });
	await control.request("drain", {});
	await expect(host.request("turn.compressionPolicy", ref)).rejects.toMatchObject({ code: "not_ready" });
});

it("单轮授权只允许 Host 复核，不能重放成功、添加权限或排空后领取", async () => {
	const [a, b] = createDurableLoopback();
	const control = createDurablePeer({
		...trusted,
		role: "control",
		peer: "host",
		transport: a,
		handlers: { "turn.verify": ({ phase }) => ({ accepted: phase === "claim" }) },
	});
	const host = createDurablePeer({ ...trusted, role: "host", peer: "control", transport: b });
	onTestFinished(() => control.close());
	await host.connect();
	const claim = {
		phase: "claim" as const,
		revision: "v1",
		messageId: "record",
		turnId: "turn",
		digest: identity.digest,
	};
	const issue = () => host.request("turn.verify", claim, { requestId: "first" });
	expect(await issue()).toEqual({ accepted: true });
	await expect(issue()).rejects.toMatchObject({ code: "conflict" });
	const extra = { ...claim, executionMode: "full-access" };
	await expect(host.request("turn.verify", extra)).rejects.toMatchObject({ code: "invalid" });
	await expect(control.request("turn.verify", claim)).rejects.toMatchObject({ code: "forbidden" });
	await control.request("drain", {});
	await expect(host.request("turn.verify", claim)).rejects.toMatchObject({ code: "not_ready" });
});

it("附件仅允许 Host 按原键交付，不接受路径、错签、重复或排空后派发", async () => {
	const [a, b] = createDurableLoopback();
	const delivered: string[] = [];
	const control = createDurablePeer({
		...trusted,
		role: "control",
		peer: "host",
		transport: a,
		handlers: {
			"operation.deliver": (key) => {
				if (key.target === "wrong") return { operationId: "other", status: "unknown" };
				delivered.push(key.operationId);
				return { operationId: key.operationId, status: "succeeded", output: "msg-1" };
			},
		},
	});
	const host = createDurablePeer({ ...trusted, role: "host", peer: "control", transport: b });
	onTestFinished(() => control.close());
	await host.connect();
	await expect(control.request("operation.deliver", identity)).rejects.toMatchObject({ code: "forbidden" });
	const extra = { ...identity, path: "other.txt" };
	await expect(host.request("operation.deliver", extra)).rejects.toMatchObject({ code: "invalid" });
	await expect(host.request("operation.deliver", { ...identity, target: "wrong" })).rejects.toMatchObject({
		code: "invalid",
	});
	const send = () => host.request("operation.deliver", identity, { requestId: "once" });
	expect(await send()).toEqual({ operationId: "op", status: "succeeded", output: "msg-1" });
	await expect(send()).rejects.toMatchObject({ code: "forbidden" });
	await control.request("drain", {});
	await expect(host.request("operation.deliver", identity)).rejects.toMatchObject({ code: "not_ready" });
	expect(delivered).toEqual(["op"]);
});

it("后台命令结算仅允许 Worker 按原票据查询布尔值，不可读输出或复用回执", async () => {
	const [a, b] = createDurableLoopback();
	let result: { accepted: boolean; output?: string } = { accepted: false };
	const host = createDurablePeer({
		...trusted,
		role: "host",
		peer: "worker",
		transport: a,
		handlers: { "command.settled": () => result },
	});
	const worker = createDurablePeer({ ...trusted, role: "worker", peer: "host", transport: b });
	onTestFinished(() => host.close());
	await worker.connect();
	const ref = { operationId: identity.digest, callId: "call", taskId: "1", digest: identity.digest };
	expect(await worker.request("command.settled", ref)).toEqual({ accepted: false });
	result = { accepted: true };
	expect(await worker.request("command.settled", ref)).toEqual({ accepted: true });
	const extra = { ...ref, command: "other" };
	await expect(worker.request("command.settled", extra)).rejects.toMatchObject({ code: "invalid" });
	await expect(worker.request("command.settled", ref, { requestId: "old" })).rejects.toMatchObject({
		code: "invalid",
	});
	await expect(host.request("command.settled", ref)).rejects.toMatchObject({ code: "forbidden" });
	await expect(worker.request("command.inspect", ref)).rejects.toMatchObject({ code: "forbidden" });
	result = { accepted: true, output: "local" };
	await expect(worker.request("command.settled", ref)).rejects.toMatchObject({ code: "invalid" });
});

it("后台命令仅向控制端报告状态，输出不可随通知或旧请求键交付", async () => {
	const [a, b] = createDurableLoopback();
	const control = createDurablePeer({
		...trusted,
		role: "control",
		peer: "host",
		transport: a,
		handlers: { "command.changed": () => ({ accepted: true }) },
	});
	const host = createDurablePeer({
		...trusted,
		role: "host",
		peer: "control",
		transport: b,
		handlers: { "command.output": ({ id }) => ({ output: id === "big" ? "文".repeat(5500) : "local" }) },
	});
	onTestFinished(() => control.close());
	await host.connect();
	const row = {
		id: "job",
		operationId: identity.digest,
		callId: "call",
		command: "check",
		startedAt: 1,
		status: "running" as const,
	};
	expect(await host.request("command.changed", row)).toEqual({ accepted: true });
	const leaking = { ...row, output: "private" };
	await expect(host.request("command.changed", leaking)).rejects.toMatchObject({ code: "invalid" });
	await expect(host.request("command.output", { id: row.id })).rejects.toMatchObject({ code: "forbidden" });
	await expect(control.request("command.output", { id: "big" })).rejects.toMatchObject({ code: "invalid" });
	await expect(control.request("command.output", { id: row.id }, { requestId: "old" })).rejects.toMatchObject({
		code: "invalid",
	});
	expect(await control.request("command.output", { id: row.id })).toEqual({ output: "local" });
	await control.request("drain", {});
	await expect(control.request("command.output", { id: row.id })).rejects.toMatchObject({ code: "not_ready" });
});

it("仅显式装配的 Host 可按原操作身份请求页面，不能透传参数、重放回执或排空后启动", async () => {
	const [a, b] = createDurableLoopback();
	const issued: string[] = [];
	const control = createDurablePeer({
		...trusted,
		role: "control",
		peer: "host",
		transport: a,
		handlers: {
			"operation.present": (key) => {
				issued.push(key.operationId);
				return { operationId: key.operationId, status: "running" };
			},
			"operation.inspect": (key) => ({
				operationId: key.target === "wrong" ? "not-original" : key.operationId,
				status: "succeeded",
				output: key.target === "big" ? "文".repeat(5500) : key.target === "limit" ? "x".repeat(16384) : "verified",
			}),
		},
	});
	const host = createDurablePeer({ ...trusted, role: "host", peer: "control", transport: b });
	onTestFinished(() => control.close());
	await host.connect();
	await expect(control.request("operation.present", identity)).rejects.toMatchObject({ code: "forbidden" });
	await expect(host.request("operation.present", start)).rejects.toMatchObject({ code: "invalid" });
	for (const method of ["operation.present", "operation.inspect"] as const) {
		const request = () => host.request(method, identity, { requestId: method });
		expect(await request()).toMatchObject({
			operationId: "op",
			status: method === "operation.present" ? "running" : "succeeded",
		});
		await expect(request()).rejects.toMatchObject({ code: "forbidden" });
	}
	for (const target of ["wrong", "big"])
		await expect(host.request("operation.inspect", { ...identity, target })).rejects.toMatchObject({
			code: "invalid",
		});
	expect(await host.request("operation.inspect", { ...identity, target: "limit" })).toMatchObject({
		output: "x".repeat(16384),
	});
	await control.request("drain", {});
	await expect(host.request("operation.present", identity)).rejects.toMatchObject({ code: "not_ready" });
	expect(await host.request("operation.inspect", identity)).toEqual({
		operationId: "op",
		status: "succeeded",
		output: "verified",
	});
	expect(issued).toEqual(["op"]);
});

for (const kind of ["loopback", "ipc"] as const) {
	describe(kind, () => {
		it("待就绪后按可信身份受理，按原请求回执去重，取消不覆盖终态，输出按作用域和游标读取", async () => {
			const worker = createDurablePeer({
				...trusted,
				transport: transport(kind, "operations"),
				role: "worker",
				peer: "host",
				required: ["operation.start", "operation.get"],
			});
			await expect(worker.request("operation.start", start)).rejects.toMatchObject({ code: "not_ready" });
			await worker.connect();
			await expect(worker.request("operation.present", identity)).rejects.toMatchObject({ code: "forbidden" });
			const original = await worker.request("operation.start", start, { requestId: "r" });
			expect(original).toEqual({ operationId: "op", status: "accepted", output: "family:principal:2:task" });
			expect(await worker.request("operation.start", start, { requestId: "r" })).toEqual(original);
			await expect(
				worker.request("operation.start", { ...start, input: null }, { requestId: "r" }),
			).rejects.toMatchObject({ code: "conflict", source: "host" });
			await expect(worker.request("operation.start", { ...start, target: "wrong" })).rejects.toMatchObject({
				code: "invalid",
			});
			await expect(worker.request("operation.start", { ...start, target: "throw" })).rejects.toMatchObject({
				code: "failed",
				message: "Handler failed; outcome unconfirmed",
				retryable: false,
			});
			await expect(worker.request("operation.get", identity, { deadline: Date.now() - 1 })).rejects.toMatchObject({
				code: "expired",
			});
			expect(await worker.request("operation.get", identity)).toEqual({
				operationId: "op",
				status: "succeeded",
				output: "1",
			});
			expect(await worker.request("operation.cancel", identity)).toMatchObject({ status: "succeeded", output: "1" });
			const chunk = { ...identity, reference: "family:log", cursor: 0, limit: 3 };
			expect(await worker.request("output.read", chunk)).toMatchObject({ data: "abc", next: 3, eof: false });
			expect(await worker.request("output.read", { ...chunk, cursor: 3 })).toMatchObject({
				data: "def",
				next: 6,
				eof: true,
			});
			await expect(worker.request("output.read", { ...chunk, reference: "other:log" })).rejects.toMatchObject({
				code: "failed",
			});
			await expect(worker.request("operation.start", { ...start, target: "disconnect" })).rejects.toMatchObject({
				code: "disconnected",
				retryable: false,
			});
			expect(worker.signal.aborted).toBe(true);
		});

		it("运行控制、窗口内交付、慢订阅快照修复、脱离、排空和关闭", async () => {
			const events: string[] = [];
			const gaps: string[] = [];
			const runtime = createDurablePeer({
				...trusted,
				role: "control",
				peer: "worker",
				transport: transport(kind, "sessions"),
				onGap: (id) => gaps.push(id),
				onEvent(event) {
					events.push(`${event.kind}:${event.eventId}`);
				},
			});
			await runtime.connect();
			expect(await runtime.request("open", { backend: "durable", sessionId: "session" })).toEqual({
				sessionId: "session",
				position: 0,
			});
			expect(await runtime.request("observe", { streamId: "s", window: 3 })).toEqual({
				mode: "snapshot",
				snapshot: { count: 0 },
				position: 0,
			});
			expect(await runtime.request("submit", { messageId: "a", input: { text: "hi" } })).toEqual({
				submissionId: "submission:a",
				accepted: true,
			});
			expect(await runtime.request("control", { turnId: "turn", action: "stop" })).toEqual({
				accepted: true,
				checkpoint: "requested",
			});
			expect(await runtime.request("control", { turnId: "old", action: "stop" })).toEqual({
				accepted: false,
				checkpoint: "stale",
			});
			await expect(runtime.request("control", { turnId: "inconsistent", action: "stop" })).rejects.toMatchObject({
				code: "invalid",
			});
			expect(await runtime.request("control", { turnId: "turn", action: "force" })).toEqual({ accepted: true });
			expect(events).toEqual(["progress:a:p", "committed:a:c", "terminal:a:t"]);
			expect(await runtime.request("observe", { streamId: "slow", window: 1, after: 1 })).toEqual({
				mode: "resume",
				position: 1,
			});
			await runtime.request("submit", { messageId: "b", input: "second" });
			expect(gaps).toEqual(["slow"]);
			await expect(runtime.request("observe", { streamId: "slow", window: 3, after: 1 })).rejects.toMatchObject({
				code: "snapshot_required",
			});
			expect(await runtime.request("observe", { streamId: "slow", window: 3 })).toEqual({
				mode: "snapshot",
				position: 2,
				snapshot: { count: 2 },
			});
			await runtime.request("detach", { streamId: "slow" });
			await runtime.request("submit", { messageId: "c", input: "detached" });
			expect(events.some((event) => event.includes(":c:"))).toBe(false);
			await runtime.request("drain", {});
			await expect(runtime.request("submit", { messageId: "d", input: null })).rejects.toMatchObject({
				code: "not_ready",
			});
			expect(await runtime.request("close", {})).toEqual({ accepted: true });
			expect(runtime.signal.aborted).toBe(true);
		});

		it("审批仅对同一身份和有效版本生效一次，改参、撤销、退休后旧批准无效", async () => {
			let current = true;
			const effects: string[] = [];
			const host = createDurablePeer({
				...trusted,
				role: "host",
				peer: "control",
				transport: transport(kind, "approval"),
				validateApproval: (approval) => current && approval.revision === "v1",
				handlers: {
					"approval.resolve": ({ approvalId, allowed }) => {
						if (allowed) effects.push(approvalId);
						return { accepted: true };
					},
				},
			});
			await host.connect();
			await expect(host.request("operation.present", identity)).rejects.toMatchObject({ code: "unavailable" });
			const item = { ...identity, approvalId: "first", deadline: Date.now() + 30_000, revision: "v1" };
			const respond = (question: string) => host.request("interaction", { interactionId: "interaction", question });
			await host.request("approval.request", item);
			await expect(respond("other")).rejects.toMatchObject({ code: "failed" });
			expect(await respond("target")).toEqual({ interactionId: "interaction", answer: "yes" });
			await expect(respond("target")).rejects.toMatchObject({ code: "failed" });
			await host.request("approval.request", { ...item, approvalId: "second" });
			await host.request("approval.retire", { ...item, approvalId: "second" });
			await expect(respond("target")).rejects.toMatchObject({ code: "failed" });
			await host.request("approval.request", { ...item, approvalId: "third" });
			current = false;
			await expect(respond("target")).rejects.toMatchObject({ code: "failed" });
			expect(effects).toEqual(["first"]);
			host.close();
		});
	});
}
