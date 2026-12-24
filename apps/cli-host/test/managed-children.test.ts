import { type Context, createAssistantMessageEventStream, Type } from "@tengen/ai";
import { createDurableLoopback, createDurablePeer } from "@tengen/runtime-node/durable";
import { expect, it, onTestFinished } from "vitest";
import { managedChildren, reviewerInstructions } from "../src/durable/managed-children.js";
import { textModel } from "../src/durable/text-binding.js";

const model = textModel("local", "offline", 32000, 512);
const request = {
	turnId: "pi:turn:1",
	revision: "rev",
	taskId: "5",
	modelKey: "local/offline",
	summary: "review",
	prompt: "approved",
	maxTokens: 512,
};
const frame: Context = {
	systemPrompt: `<instructions>\n${reviewerInstructions}\n</instructions>`,
	messages: [{ role: "user", content: request.prompt, timestamp: 1 }],
	tools: [],
};
async function open() {
	const options = { epoch: 1, subject: "isolated", family: "parent" };
	const [a, b] = createDurableLoopback();
	const controller = createDurablePeer({
		...options,
		role: "control",
		peer: "host",
		transport: a,
		handlers: { "child.confirm": () => ({ accepted: true }) },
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
	async function approve(taskId: string) {
		const { ticket } = await worker.request("child.authorize", { ...request, taskId });
		if (!ticket) throw new Error("Expected permission");
		return ticket;
	}
	return { worker, invoke, approve, frames };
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
			systemPrompt: reviewerInstructions,
			messages: [{ role: "user", content: request.prompt, timestamp: expect.any(Number) }],
		},
	]);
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
