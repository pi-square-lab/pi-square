import { mkdir, readFile } from "node:fs/promises";
import { delimiter, dirname, join, relative } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { RpcClient } from "../src/rpc/rpc-client.js";
import { durableCli } from "./support/durable-cli.js";

// 不根据开发机的 Provider 凭据决定测试是否执行，也不把旧目录当作工作区配置来源。
async function startClient() {
	const { entries, fixture, server } = await durableCli();
	const workspace = join(fixture.home, "project");
	await mkdir(workspace);
	const client = new RpcClient({
		cliPath: entries,
		cwd: workspace,
		env: {
			PATH: [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter),
			HOME: fixture.root,
			USERPROFILE: fixture.root,
			APPDATA: join(fixture.root, "app-data"),
			LOCALAPPDATA: join(fixture.root, "local-app-data"),
			PI_SQUARE_HOME: fixture.home,
		},
		provider: "test",
		model: "test-model",
		args: ["--offline"],
	});
	onTestFinished(() => client.stop());
	await client.start();
	return { client, fixture, server, workspace };
}

describe("RpcClient 本机隔离合同", () => {
	it("只使用已登记产品根内的模型和会话，完成文本、统计和重命名", async () => {
		const { client, fixture, server } = await startClient();
		const initial = await client.getState();
		expect(initial).toMatchObject({
			model: { provider: "test", id: "test-model" },
			messageCount: 0,
			isStreaming: false,
		});
		expect(initial.sessionFile).toBeDefined();
		const path = initial.sessionFile!;
		expect(relative(join(fixture.agentDir, "sessions"), path)).not.toMatch(/^\.\./);
		expect(path.endsWith("session.sqlite")).toBe(true);
		const events = await client.promptAndWait("local conversation");
		expect(events.filter((event) => event.type === "agent_end")).toHaveLength(1);
		expect(await client.getLastAssistantText()).toBe("answer-0");
		expect((await client.getMessages()).map((message) => message.role)).toEqual(["user", "assistant"]);
		expect(await client.getSessionStats()).toMatchObject({
			sessionId: initial.sessionId,
			userMessages: 1,
			assistantMessages: 1,
		});
		await client.setSessionName("synthetic");
		expect(await client.getState()).toMatchObject({ sessionName: "synthetic", sessionFile: path, messageCount: 2 });
		expect(server.requests).toHaveLength(1);
	}, 30_000);

	it("拒绝本机命令、导出、切会话和改模，不将尝试写入模型历史", async () => {
		const { client, workspace, server } = await startClient();
		const initial = await client.getState();
		const output = join(workspace, "report.html");
		for (const request of [
			() => client.compact(),
			() => client.bash("echo unauthorized > unexpected.txt"),
			() => client.exportHtml(output),
			() => client.newSession(),
			() => client.setThinkingLevel("high"),
			() => client.cycleThinkingLevel(),
			() => client.getAvailableModels(),
		]) {
			await expect(request()).rejects.toThrow(/not supported/);
		}
		expect(await client.getState()).toMatchObject({ sessionId: initial.sessionId, messageCount: 0 });
		await expect(readFile(output)).rejects.toMatchObject({ code: "ENOENT" });
		await expect(readFile(join(workspace, "unexpected.txt"))).rejects.toMatchObject({ code: "ENOENT" });
		await client.promptAndWait("ordinary prompt");
		expect(server.requests).toHaveLength(1);
		expect(server.requests[0].rawBody).not.toContain("unauthorized");
	}, 30_000);
});
