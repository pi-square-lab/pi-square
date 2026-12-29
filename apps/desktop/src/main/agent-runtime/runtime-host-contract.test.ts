import type { SessionEvent } from "@pi-square/runtime-core";
import { expect, it, onTestFinished } from "vitest";
import { getDesktopSandboxAuthorizationBroker } from "../conversations/sandbox-authorization-broker.js";
import { managedProjectFixture } from "./managed-project.fixture.js";

it("项目读工具按提交顺序交付用量和终态，冷重开不再请求模型或批准", async () => {
	const { open, config, calls, tools, model } = await managedProjectFixture();
	tools.set(1, { name: "read_project_file", input: {} });
	let approvals = 0;
	onTestFinished(
		getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async () => {
			approvals++;
			return "allow_once";
		}),
	);
	const runtime = open("user", true);
	const session = await runtime.createConversation({ ...config, sessionId: "family" });
	const path = session.sessionPath;
	const events: SessionEvent[] = [];
	const off = session.subscribe((event) => events.push(event));
	const request = { text: "read the selected file", messageId: "read-once" };
	const result = await session.prompt(request);
	off();
	expect(result.status).toBe("completed");
	expect(events.filter((event) => event.type === "usage.update")).toMatchObject([
		{ input: 8, output: 3, model: { id: model.id, provider: model.provider } },
		{ input: 8, output: 3, model: { id: model.id, provider: model.provider } },
	]);
	expect(
		events
			.map((event) => event.type)
			.filter((type) =>
				["conversation.turn.started", "tool.start", "tool.end", "conversation.turn.completed"].includes(type),
			),
	).toEqual(["conversation.turn.started", "tool.start", "tool.end", "conversation.turn.completed"]);
	const history = session.readMessages();
	expect(history.map(({ role }) => role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
	expect(calls[0]).not.toContain("private-content");
	expect(calls[1]).toContain("private-content");
	await runtime.close();
	const restored = await open().createConversation({ ...config, sessionPath: path });
	expect(restored.readMessages()).toEqual(history);
	expect(restored.readState().model?.id).toBe(model.id);
	expect(await restored.prompt(request)).toMatchObject({ status: "completed", turnId: result.turnId });
	expect(calls).toHaveLength(2);
	expect(approvals).toBe(1);
}, 60000);

it("同根重开合并为一个写者；其他项目、全访问和不在授权内的模型均不准入", async () => {
	const { open, config, calls, model } = await managedProjectFixture();
	const first = open("user", true);
	const session = await first.createConversation({ ...config, sessionId: "family" });
	await session.prompt("before restart");
	const sessionPath = session.sessionPath;
	await first.close();
	const next = open();
	for (const overrides of [
		{ cwd: `${config.cwd}-other` },
		{ executionMode: "full-access" as const },
		{ model: { ...model, id: "unbound" } },
	]) {
		await expect(next.createConversation({ ...config, sessionPath, ...overrides })).rejects.toThrow();
	}
	const [a, b] = await Promise.all([
		next.createConversation({ ...config, sessionPath }),
		next.createConversation({ ...config, sessionPath }),
	]);
	expect(a.sessionId).toBe(b.sessionId);
	await a.prompt("after restart");
	expect(b.readMessages().map((message) => message.role)).toEqual(["user", "assistant", "user", "assistant"]);
	expect(calls).toHaveLength(2);
	expect(calls[1]).toContain("before restart");
}, 60000);

it("多会话共享 Host 时撤权只中断原族，迟到的消息不能写入另一族", async () => {
	const { open, config, held, calls, revoke, disconnected } = await managedProjectFixture();
	const runtime = open("user", true);
	const a = await runtime.createConversation({ ...config, sessionId: "family" });
	const b = await runtime.createConversation({ ...config, sessionId: "shared-1" });
	held.add(1);
	const pending = a.prompt("first-private");
	const rejected = expect(pending).rejects.toThrow();
	await expect.poll(() => calls.length, { timeout: 10000 }).toBe(1);
	revoke();
	await rejected;
	await expect.poll(() => disconnected.has(1)).toBe(true);
	expect((await b.prompt("other family")).status).toBe("completed");
	expect(calls).toHaveLength(2);
	expect(calls[1]).not.toContain("first-private");
	expect(() => a.readHistory()).toThrow();
}, 60000);
