import { expect, it } from "vitest";
import { durableCli, prompt } from "./support/durable-cli.js";

it("切换需要重新授权，跨进程工作区状态和上下文互不污染", async () => {
	const { open, server } = await durableCli();
	const first = await open();
	await prompt(first.rpc, "private-A");
	await first.rpc.request("name", "set_session_name", { name: "only-A" });
	await first.rpc.close();
	const second = await open();
	expect(second.path).not.toBe(first.path);
	expect(second.state.data?.sessionName).toBeUndefined();
	expect(await second.rpc.request("move", "switch_session", { sessionPath: first.path })).toMatchObject({
		success: false,
	});
	await prompt(second.rpc, "private-B");
	await second.rpc.close();
	const previous = await open(["--session", first.path]);
	expect(previous.state.data?.sessionName).toBe("only-A");
	await prompt(previous.rpc, "continue-A");
	expect(server.requests[1].rawBody).not.toContain("private-A");
	expect(server.requests[2].rawBody).toContain("private-A");
	expect(server.requests[2].rawBody).not.toContain("private-B");
}, 30000);

it.each([false, true])(
	"IM 与普通 RPC 不继承另一场景历史：IM=%s",
	async (enableHostBridge) => {
		const { open, start, server } = await durableCli();
		const original = await open([], { enableHostBridge });
		await prompt(original.rpc, "scene-confidential");
		await original.rpc.close();
		const cross = start(["--session", original.path], { enableHostBridge: !enableHostBridge });
		expect(await cross.waitForExit()).toBe(2);
		expect(cross.frames).toMatchObject([{ success: false, errorCode: "session_incompatible" }]);
		expect(JSON.stringify(cross.frames)).not.toContain("scene-confidential");
		const restored = await open(["--continue"], { enableHostBridge });
		expect(restored.path).toBe(original.path);
		expect(server.requests).toHaveLength(1);
	},
	30000,
);
