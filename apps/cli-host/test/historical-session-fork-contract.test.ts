import { readdir, readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { durableCli, prompt } from "./support/durable-cli.js";
import {
	LEGACY_EXECUTION_MARKERS,
	writeLegacyExecutionSessionFixture,
} from "./support/legacy-session-execution-fixture.js";

it("旧分支不参与恢复、重编和分叉，新会话只继承本产品记录", async () => {
	const { open, start, fixture, server } = await durableCli();
	const { rpc, path } = await open();
	await prompt(rpc, "new-only");
	await rpc.close();
	const old = await writeLegacyExecutionSessionFixture(fixture);
	const before = await readdir(fixture.conversationDir);
	const rejected = start(["--session", old.sourcePath]);
	expect(await rejected.waitForExit()).toBe(2);
	expect(rejected.frames).toMatchObject([{ success: false, errorCode: "session_incompatible" }]);
	const resumed = await open(["--continue"]);
	expect(resumed.path).toBe(path);
	expect(await resumed.rpc.request("old-fork", "fork", { entryId: "legacy-tail" })).toMatchObject({ success: false });
	await prompt(resumed.rpc, "after-reopen");
	await resumed.rpc.close();
	expect(await readFile(old.sourcePath, "utf8")).toBe(old.content);
	expect(await readdir(fixture.conversationDir)).toEqual(before);
	expect(server.requests).toHaveLength(2);
	expect(server.requests[1].rawBody).toContain("new-only");
	for (const marker of Object.values(LEGACY_EXECUTION_MARKERS))
		expect(server.requests[1].rawBody).not.toContain(marker);
}, 30000);
