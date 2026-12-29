import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { durableCli, prompt } from "./support/durable-cli.js";
import { textResponseEvents, toolCallResponseEvents } from "./support/openai-responses-test-server.js";

it("未获授权的后台命令不会创建进程，关闭后能由新 Worker 取得原写锁", async () => {
	const { open, fixture, server } = await durableCli((_request, index) => ({
		kind: "events",
		events:
			index === 0
				? toolCallResponseEvents("bash", { command: "echo unexpected > background.pid", run_in_background: true })
				: textResponseEvents("recovered"),
	}));
	const { rpc, path } = await open();
	await prompt(rpc, "start background");
	expect(await rpc.close()).toBe(0);
	await expect(readFile(join(fixture.workspace, "background.pid"))).rejects.toMatchObject({ code: "ENOENT" });
	expect(server.requests).toHaveLength(1);
	const reopened = await open(["--session", path]);
	expect(reopened.path).toBe(path);
	expect(await reopened.rpc.close()).toBe(0);
}, 30000);

it("写者存活时不转移身份，EOF 清理后可重开原会话，不重复调用模型", async () => {
	const { open, start, server } = await durableCli();
	const { rpc, path } = await open();
	await prompt(rpc, "committed");
	const other = start(["--session", path]);
	expect(await other.waitForExit()).toBe(2);
	expect(other.frames).toMatchObject([{ command: "startup", errorCode: "session_locked" }]);
	expect(await rpc.close()).toBe(0);
	const restored = await open(["--session", path]);
	expect(restored.state.data?.messageCount).toBe(2);
	expect(server.requests).toHaveLength(1);
}, 30000);
