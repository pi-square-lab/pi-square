import { join } from "node:path";
import { expect, it } from "vitest";
import { readSessionFile } from "./support/agent-rpc-test-process.js";
import { durableCli, prompt } from "./support/durable-cli.js";

it.each(["switch_session", "fork", "new_session", "consecutive"])(
	"%s 未获新授权，紧随的提示只由原 Worker 接受一次",
	async (mode) => {
		const { open, fixture, server } = await durableCli();
		const source = await open();
		await prompt(source.rpc, "source-only");
		await source.rpc.close();
		const target = await open();
		await prompt(target.rpc, "target-only");
		await target.rpc.close();
		const { rpc } = await open(["--session", source.path]);
		const mark = rpc.mark();
		const commands = mode === "consecutive" ? ["switch_session", "switch_session"] : [mode];
		for (const [index, type] of commands.entries())
			rpc.send({
				id: `move-${index}`,
				type,
				sessionPath: index ? join(fixture.root, "unbound.jsonl") : target.path,
				entryId: "arbitrary",
			});
		rpc.send({ id: "queued", type: "prompt", message: "queued-after-denial" });
		await rpc.waitFor((frame) => frame.type === "agent_end", mark);
		for (const [index, type] of commands.entries())
			expect(await rpc.waitFor((frame) => frame.id === `move-${index}`, mark)).toMatchObject({
				type: "response",
				command: type,
				success: false,
			});
		const events = rpc.framesSince(mark);
		expect(events.filter((frame) => frame.id === "queued")).toMatchObject([{ command: "prompt", success: true }]);
		expect(events.filter((frame) => frame.type === "agent_end")).toHaveLength(1);
		expect(readSessionFile(await rpc.request("after", "get_state"))).toBe(source.path);
		expect(server.requests).toHaveLength(3);
		expect(server.requests[2].rawBody).toContain("queued-after-denial");
		expect(server.requests[2].rawBody).toContain("source-only");
		expect(server.requests[2].rawBody).not.toContain("target-only");
		await rpc.close();
		const unmodified = await open(["--session", target.path]);
		expect(unmodified.state).toMatchObject({ data: { messageCount: 2 } });
		expect(JSON.stringify(await unmodified.rpc.request("messages", "get_messages"))).not.toContain(
			"queued-after-denial",
		);
	},
	40000,
);
