import { expect, it } from "vitest";
import { readSessionFile } from "./support/agent-rpc-test-process.js";
import { durableCli, prompt } from "./support/durable-cli.js";
import { textResponseEvents } from "./support/openai-responses-test-server.js";

it.each(["new_session", "switch_session", "fork"])(
	"在途模型流拒绝 %s，只有明确 abort 才结束并允许原路径重开",
	async (type) => {
		const { open, server } = await durableCli((_request, index) =>
			index === 0
				? { kind: "hold", events: textResponseEvents("partial-before-stop").slice(0, 3) }
				: { kind: "events", events: textResponseEvents("recovered") },
		);
		const target = await open();
		await target.rpc.close();
		const { rpc, path } = await open();
		const mark = rpc.mark();
		expect(await rpc.request("held", "prompt", { message: "hold" })).toMatchObject({ success: true });
		await rpc.waitFor((frame) => frame.type === "message_update", mark);
		expect(await rpc.request("move", type, { sessionPath: target.path, entryId: "unbound" })).toMatchObject({
			success: false,
		});
		const live = await rpc.request("live", "get_state");
		expect(readSessionFile(live)).toBe(path);
		expect(live).toMatchObject({ data: { isStreaming: true } });
		expect(await rpc.request("stop", "abort")).toMatchObject({ success: true });
		await server.waitForHeldRequestClosed();
		await rpc.waitFor((frame) => frame.type === "agent_end", mark);
		expect(rpc.framesSince(mark).filter((frame) => frame.type === "agent_end")).toHaveLength(1);
		await prompt(rpc, "after-stop");
		expect(await rpc.close()).toBe(0);
		const restored = await open(["--session", path]);
		await prompt(restored.rpc, "after-restart");
		expect(server.requests).toHaveLength(3);
		expect(server.requests[2].rawBody).toContain("after-stop");
	},
	30000,
);
