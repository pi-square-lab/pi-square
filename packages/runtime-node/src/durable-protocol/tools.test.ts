import { Value } from "@sinclair/typebox/value";
import { expect, it, onTestFinished } from "vitest";
import {
	createDurableLoopback,
	createDurablePeer,
	type DurableJson,
	type DurableParams,
	type DurableReply,
	operationDigest,
} from "../durable.js";
import { methods, validReply } from "./contract.js";
import { trusted } from "./fixture.js";

const turn = { turnId: "pi:turn:7", revision: "r1" };
const bind = { ...turn, modelKey: "offline/local" };
const tool = {
	name: "lookup",
	description: "Lookup a book",
	parameters: { type: "object", properties: { query: { type: "string" } } },
	source: "plugin" as const,
	owner: "books",
	version: "a".repeat(64),
};
const input = { query: "示例" };
const call: DurableParams<"tools.invoke"> = {
	operationId: "op",
	taskId: "task",
	callId: "call",
	target: "books:lookup",
	digest: operationDigest(input),
	turnId: turn.turnId,
	name: tool.name,
	version: tool.version,
	input,
};

it("Worker 经 Host 领取本轮目录，由 Host 按原操作键交付实际参数；排空后只允许释放", async () => {
	const [a, b] = createDurableLoopback();
	const [c, d] = createDurableLoopback();
	const delivered: DurableParams<"tools.invoke">[] = [];
	const retired: DurableParams<"tools.retire">[] = [];
	const catalog: DurableReply<"tools.acquire"> = { tools: [tool, { ...tool, name: "remote", source: "mcp" }] };
	const previous = { ...turn, turnId: "pi:turn:6" };
	const progressive: DurableReply<"tools.acquire"> = { progressive: true, tools: [tool] };
	const control = createDurablePeer({
		...trusted,
		role: "control",
		peer: "host",
		transport: a,
		handlers: {
			"tools.acquire": ({ modelKey, turnId }) => {
				if (modelKey !== bind.modelKey) return { tools: [] };
				return turnId === previous.turnId ? progressive : catalog;
			},
			"tools.project": () => ({ hidden: [tool.name], blocks: [] }),
			"tools.invoke": (request) => {
				delivered.push(request);
				return {
					operationId: request.operationId,
					status: "succeeded",
					output: request.input.query === input.query ? "found" : "missing",
				};
			},
			"tools.cancel": ({ operationId }) => ({ accepted: operationId === call.operationId }),
			"tools.retire": (request) => {
				retired.push(request);
				return { accepted: true };
			},
		},
	});
	const host = createDurablePeer({
		...trusted,
		role: "host",
		peer: "control",
		transport: b,
		required: ["tools.acquire", "tools.retire", "tools.invoke"],
	});
	const service = createDurablePeer({
		...trusted,
		role: "host",
		peer: "worker",
		transport: c,
		handlers: {
			"tools.bind": (request) => host.request("tools.acquire", request),
			"tools.frame": (request) => host.request("tools.project", request),
			"tools.release": (request) => host.request("tools.retire", request),
		},
	});
	const worker = createDurablePeer({
		...trusted,
		role: "worker",
		peer: "host",
		transport: d,
		required: ["tools.bind", "tools.release"],
	});
	onTestFinished(() => {
		control.close();
		service.close();
	});
	await Promise.all([host.connect(), worker.connect()]);
	const first = await worker.request("tools.bind", { ...bind, ...previous });
	expect(first).toEqual(progressive);
	expect(delivered).toEqual([]);
	expect(await worker.request("tools.release", previous)).toEqual({ accepted: true });
	expect(await worker.request("tools.bind", bind)).toEqual(catalog);
	expect(await worker.request("tools.frame", bind)).toEqual({ hidden: [tool.name], blocks: [] });
	await expect(worker.request("tools.project", bind)).rejects.toMatchObject({ code: "forbidden" });
	await expect(host.request("tools.project", bind, { requestId: "cached" })).rejects.toMatchObject({
		code: "invalid",
	});
	await expect(worker.request("tools.acquire", bind)).rejects.toMatchObject({ code: "forbidden" });
	await expect(worker.request("tools.invoke", call)).rejects.toMatchObject({ code: "forbidden" });
	await expect(control.request("tools.invoke", call)).rejects.toMatchObject({ code: "forbidden" });
	await expect(host.request("tools.bind", bind)).rejects.toMatchObject({ code: "forbidden" });
	await expect(worker.request("tools.retire", turn)).rejects.toMatchObject({ code: "forbidden" });
	await expect(host.request("tools.release", turn)).rejects.toMatchObject({ code: "forbidden" });
	await expect(worker.request("tools.bind", { ...bind, turnId: "pi:turn:0" })).rejects.toMatchObject({
		code: "invalid",
	});
	const preview = { ...call, preview: JSON.stringify(input) };
	await expect(host.request("tools.invoke", preview)).rejects.toMatchObject({ code: "invalid" });
	await expect(host.request("tools.invoke", call, { requestId: "cached" })).rejects.toMatchObject({ code: "invalid" });
	await expect(
		host.request("tools.invoke", { ...call, input: { query: "x".repeat(128 * 1024) } }),
	).rejects.toMatchObject({ code: "invalid" });
	expect(await host.request("tools.invoke", call)).toEqual({
		operationId: "op",
		status: "succeeded",
		output: "found",
	});
	await control.request("drain", {});
	const { operationId, taskId, callId, target, digest, turnId } = call;
	const cancel = { operationId, taskId, callId, target, digest, turnId };
	await expect(worker.request("tools.cancel", cancel)).rejects.toMatchObject({ code: "forbidden" });
	await expect(host.request("tools.cancel", call)).rejects.toMatchObject({ code: "invalid" });
	expect(await host.request("tools.cancel", cancel)).toEqual({ accepted: true });
	await expect(host.request("tools.acquire", bind)).rejects.toMatchObject({ code: "not_ready" });
	await expect(host.request("tools.project", bind)).rejects.toMatchObject({ code: "not_ready" });
	await expect(host.request("tools.invoke", call)).rejects.toMatchObject({ code: "not_ready" });
	expect(await worker.request("tools.release", turn)).toEqual({ accepted: true });
	expect(delivered).toEqual([call]);
	expect(retired).toEqual([previous, turn]);
});

it.each(["tools.bind", "tools.acquire"] as const)("%s 仅按需模式要求非空单一来源，搜索名始终保留", (method) => {
	const valid = (reply: DurableJson) => validReply(method, bind, reply);
	const remote = { ...tool, name: "remote", source: "mcp" };
	const reserved = { ...tool, name: "tool_search" };
	expect(valid({ tools: [tool, remote] })).toBe(true);
	expect(valid({ progressive: true, tools: [remote, { ...remote, name: "other", owner: "second" }] })).toBe(true);
	expect(valid({ progressive: true, tools: [] })).toBe(false);
	expect(valid({ progressive: true, tools: [tool, remote] })).toBe(false);
	expect(valid({ progressive: true, tools: [tool, tool] })).toBe(false);
	expect(valid({ progressive: true, tools: [tool, reserved] })).toBe(false);
	expect(valid({ tools: [tool, reserved] })).toBe(false);
	for (const progressive of [false, "true", 1, null]) expect(valid({ progressive, tools: [tool] })).toBe(false);
});

it("动态工具帧限制指令归属和总大小，不接受核心块、重复投影或任意启动指令", () => {
	const block = { owner: "books", id: "plugin.books.context", content: "verified", priority: 850 };
	for (const method of ["tools.frame", "tools.project"] as const) {
		const valid = (blocks: DurableJson[], hidden: string[] = []) => validReply(method, bind, { blocks, hidden });
		expect(valid([block])).toBe(true);
		expect(valid([block, block])).toBe(false);
		expect(valid([], ["x", "x"])).toBe(false);
		const invalid: Record<string, DurableJson>[] = [
			{ id: "core.mode" },
			{ owner: "other" },
			{ priority: 1000 },
			{ content: "文".repeat(6000) },
			{ handlerId: "x" },
		];
		for (const extra of invalid) expect(valid([{ ...block, ...extra }])).toBe(false);
	}
});

it("未协商工具能力时不可领取或派发", async () => {
	const [a, b] = createDurableLoopback();
	const control = createDurablePeer({ ...trusted, role: "control", peer: "host", transport: a });
	const host = createDurablePeer({ ...trusted, role: "host", peer: "control", transport: b });
	onTestFinished(() => control.close());
	await host.connect();
	await expect(host.request("tools.acquire", bind)).rejects.toMatchObject({ code: "unavailable" });
	await expect(host.request("tools.invoke", call)).rejects.toMatchObject({ code: "unavailable" });
});

it("Worker 要求逐轮工具而旧 Host 未提供时握手失败", async () => {
	const [a, b] = createDurableLoopback();
	const host = createDurablePeer({ ...trusted, role: "host", peer: "worker", transport: a });
	const worker = createDurablePeer({
		...trusted,
		role: "worker",
		peer: "host",
		transport: b,
		required: ["tools.bind", "tools.release"],
	});
	onTestFinished(() => host.close());
	await expect(worker.connect()).rejects.toMatchObject({ code: "incompatible" });
});

it("工具声明与调用参数只接受 JSON 对象，拒绝重复名称、错版、额外字段和预览代参", () => {
	const invalid: Record<string, DurableJson>[] = [
		{ parameters: [] },
		{ parameters: null },
		{ source: "shell" },
		{ version: "v1" },
		{ handler: "other" },
	];
	for (const method of ["tools.bind", "tools.acquire"] as const) {
		expect(validReply(method, bind, { tools: [] })).toBe(true);
		expect(validReply(method, bind, { tools: [tool, { ...tool, owner: "other" }] })).toBe(false);
		for (const extra of invalid) expect(validReply(method, bind, { tools: [{ ...tool, ...extra }] })).toBe(false);
	}
	const { input: actual, ...key } = call;
	for (const payload of [
		{ ...key, preview: JSON.stringify(actual) },
		{ ...call, digest: "bad" },
		{ ...call, version: "bad" },
		{ ...call, input: [] },
		{ ...call, input: null },
		{ ...call, input: "{}" },
	])
		expect(Value.Check(methods["tools.invoke"].params, payload)).toBe(false);
});

it("中断核账只接收工具名与原操作终态，不混入后台票据或输出", () => {
	const receipt = { operationId: operationDigest(input), toolName: "create_project_file", status: "succeeded" };
	const valid = (change: Record<string, DurableJson>) =>
		validReply("session.reconcile", {}, { receipt: { ...receipt, ...change } });
	expect(valid({})).toBe(true);
	expect(valid({ status: "failed" })).toBe(true);
	for (const status of ["unknown", "accepted", "cancelled", "running"]) expect(valid({ status })).toBe(false);
	expect(valid({ output: "private" })).toBe(false);
	expect(valid({ operationId: "wrong" })).toBe(false);
	expect(valid({ acceptance: { taskId: "1", callId: "call", digest: receipt.operationId } })).toBe(false);
});

it("回执按原操作 ID 关联，成功须有短文本，拒绝或未知不能冒充输出", () => {
	const reply = (value: DurableJson) => validReply("tools.invoke", call, value);
	for (const status of ["unknown", "denied", "failed"]) expect(reply({ operationId: "op", status })).toBe(true);
	for (const status of ["unknown", "denied"]) expect(reply({ operationId: "op", status, output: "done" })).toBe(false);
	expect(reply({ operationId: "other", status: "succeeded", output: "done" })).toBe(false);
	expect(reply({ operationId: "op", status: "succeeded" })).toBe(false);
	for (const status of ["succeeded", "failed"]) {
		expect(reply({ operationId: "op", status, output: "x".repeat(16384) })).toBe(true);
		expect(reply({ operationId: "op", status, output: "文".repeat(5500) })).toBe(false);
	}
});
