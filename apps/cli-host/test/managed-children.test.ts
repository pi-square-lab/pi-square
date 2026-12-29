import { type Context, createAssistantMessage, createAssistantMessageEventStream, Type } from "@pi-square/ai";
import { createDurableLoopback, createDurablePeer, type DurableParams } from "@pi-square/runtime-node/durable";
import { manualTeamTool } from "@pi-square/runtime-pi-durable";
import { expect, it, onTestFinished } from "vitest";
import { assertChildTool, childInstructions, managedChildren } from "../src/durable/managed-children.js";
import { textModel } from "../src/durable/text-binding.js";

const model = textModel("local", "offline", 32000, 512);
type ChildRequest = DurableParams<"child.authorize">;
const request: ChildRequest = {
	role: "reviewer",
	turnId: "pi:turn:1",
	revision: "rev",
	taskId: "5",
	modelKey: "local/offline",
	summary: "review",
	prompt: "approved",
	maxTokens: 512,
};
const frame: Context = {
	systemPrompt: `<instructions>\n${childInstructions.reviewer}\n</instructions>`,
	messages: [{ role: "user", content: request.prompt, timestamp: 1 }],
	tools: [],
};
async function open() {
	const options = { epoch: 1, subject: "isolated", family: "parent" };
	const [a, b] = createDurableLoopback();
	const confirmations: ChildRequest[] = [];
	const controller = createDurablePeer({
		...options,
		role: "control",
		peer: "host",
		transport: a,
		handlers: {
			"child.confirm": (approval) => {
				confirmations.push(approval);
				return { accepted: true };
			},
		},
	});
	const control = createDurablePeer({ ...options, role: "host", peer: "control", transport: b });
	const frames: Context[] = [];
	const children = managedChildren(control, request.revision, (_, context) => {
		frames.push(context);
		return createAssistantMessageEventStream();
	});
	const [c, d] = createDurableLoopback();
	const host = createDurablePeer({
		...options,
		role: "host",
		peer: "worker",
		transport: c,
		handlers: children.handlers,
	});
	const worker = createDurablePeer({ ...options, role: "worker", peer: "host", transport: d });
	onTestFinished(() => {
		for (const peer of [controller, control, host, worker]) peer.close();
	});
	await control.connect();
	await worker.connect();
	const abort = new AbortController();
	function invoke(ticket: string, context = frame, maxTokens = 512) {
		return children.childStream(ticket, model, context, { signal: abort.signal, maxTokens });
	}
	async function approve(taskId: string, role: ChildRequest["role"] = "reviewer") {
		const { ticket } = await worker.request("child.authorize", { ...request, taskId, role });
		if (!ticket) throw new Error("Expected permission");
		return ticket;
	}
	return { worker, invoke, approve, frames, confirmations };
}

it("许可只作用于本连接的一次请求，不能重放或在同一时间再次授权", async () => {
	const { invoke, approve, frames, worker } = await open();
	const ticket = await approve("1");
	expect(() => invoke("unknown")).toThrow("permission");
	invoke(ticket);
	expect(() => invoke(ticket)).toThrow("permission");
	expect(await worker.request("child.authorize", request)).toEqual({});
	expect(frames).toEqual([
		{
			systemPrompt:
				"Review only the supplied task. Return a concise text answer. You have no tools or access to the parent conversation.",
			messages: [{ role: "user", content: request.prompt, timestamp: expect.any(Number) }],
		},
	]);
});

it.each(["analyst", "planner"] as const)("%s 只能使用原审批的独立角色，错配后不能换回重试", async (role) => {
	const { invoke, approve, frames, confirmations } = await open();
	const instructions = childInstructions[role];
	const approved = { ...frame, systemPrompt: `<instructions>\n${instructions}\n</instructions>` };
	const wrong = await approve("1", role);
	const swapped = childInstructions[role === "analyst" ? "planner" : "analyst"];
	expect(() => invoke(wrong, { ...frame, systemPrompt: `<instructions>\n${swapped}\n</instructions>` })).toThrow(
		"context",
	);
	expect(() => invoke(wrong, approved)).toThrow("permission");
	expect(frames).toEqual([]);
	const ticket = await approve("2", role);
	expect(confirmations).toEqual(["1", "2"].map((taskId) => ({ ...request, taskId, role })));
	invoke(ticket, approved);
	expect(() => invoke(ticket, approved)).toThrow("permission");
	expect(frames).toEqual([
		{
			systemPrompt: instructions,
			messages: [{ role: "user", content: request.prompt, timestamp: expect.any(Number) }],
		},
	]);
});

it("追加只接受已确认的纯文本问答，拒绝换文与超限，重建消息不携带其他字段", async () => {
	const { worker, invoke, frames, confirmations } = await open();
	const prior = [{ prompt: "original", answer: "first reply" }];
	const authorize = (taskId: string) => worker.request("child.authorize", { ...request, taskId, prior });
	const oversized = [{ prompt: "original", answer: "文".repeat(8192) }];
	expect(await worker.request("child.authorize", { ...request, prior: oversized })).toEqual({});
	expect(confirmations).toEqual([]);
	const reply = createAssistantMessage({ api: model.api, provider: model.provider, model: model.id });
	reply.content.push({ type: "text", text: "first reply" });
	reply.errorMessage = "private metadata";
	const follow: Context = {
		...frame,
		messages: [{ role: "user", content: "original", timestamp: 1 }, reply, ...frame.messages],
	};
	const wrong = (await authorize("1")).ticket!;
	expect(() => invoke(wrong, { ...follow, messages: [...frame.messages, reply, ...frame.messages] })).toThrow(
		"context",
	);
	expect(() => invoke(wrong, follow)).toThrow("permission");
	const ticket = (await authorize("2")).ticket!;
	invoke(ticket, follow);
	expect(frames).toMatchObject([
		{
			messages: [
				{ role: "user", content: "original" },
				{ role: "assistant", content: [{ type: "text", text: "first reply" }] },
				{ role: "user", content: request.prompt },
			],
		},
	]);
	expect(JSON.stringify(frames)).not.toContain("private metadata");
});

it("独立授权的子代理可以和工具搜索同帧，但不得混入计划模式或改变角色声明", () => {
	const { name, description, inputSchema } = manualTeamTool;
	const master = { name, description, parameters: Type.Unsafe(inputSchema) };
	const search = { name: "tool_search", description: "Search", parameters: Type.Object({}) };
	const parent = { messages: frame.messages, tools: [search, master] };
	assertChildTool(parent, true);
	expect(() => assertChildTool(parent, false)).toThrow("declaration");
	for (const tools of [
		[{ ...search, name: "exit_plan_mode" }, master],
		[{ ...master, description: "Custom delegation" }],
		[{ ...master, parameters: Type.Object({}) }],
	])
		expect(() => assertChildTool({ ...parent, tools }, true)).toThrow("declaration");
});

it("拒绝夹带工具、父历史、额外指令和预算覆盖，错配或撤销后不能重用", async () => {
	const { worker, invoke, approve, frames } = await open();
	for (const [index, invalid] of [
		{ ...frame, messages: [...frame.messages, ...frame.messages] },
		{ ...frame, systemPrompt: "unapproved" },
		{ ...frame, tools: [{ name: "read", description: "read", parameters: Type.Object({}) }] },
	].entries()) {
		const ticket = await approve(String(index + 1));
		expect(() => invoke(ticket, invalid)).toThrow("context");
		expect(() => invoke(ticket)).toThrow("permission");
	}
	const over = await approve("4");
	expect(() => invoke(over, frame, 513)).toThrow("context");
	const cancelled = await approve("5");
	await worker.request("child.cancel", { taskId: "5" });
	expect(() => invoke(cancelled)).toThrow("permission");
	expect(frames).toEqual([]);
});
