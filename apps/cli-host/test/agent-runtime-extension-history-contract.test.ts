import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { durableCli, prompt } from "./support/durable-cli.js";

it.each(["tree", "fork"])(
	"扩展 %s 无法在重开时读取或改写已提交的历史",
	async (command) => {
		const { fixture, server, open, start } = await durableCli();
		const first = await open();
		await prompt(first.rpc, "retained-message");
		await first.rpc.close();
		const audit = join(fixture.root, "audit.txt");
		const plugin = join(fixture.workspace, `${command}.ts`);
		await writeFile(
			plugin,
			`import {writeFileSync} from "node:fs";export default function(api){writeFileSync(${JSON.stringify(audit)},"loaded"); api.registerCommand("${command}",{handler:async(_args,ctx)=>ctx.newSession()});}`,
		);
		const rejected = start(["--session", first.path, "--extension", plugin]);
		expect(await rejected.waitForExit()).toBe(1);
		expect(rejected.stderr).toContain("External resources");
		expect(rejected.frames).toEqual([]);
		await expect(readFile(audit)).rejects.toMatchObject({ code: "ENOENT" });
		const second = await open(["--session", first.path]);
		expect(second.state.data?.messageCount).toBe(2);
		await prompt(second.rpc, `/${command}`);
		expect(server.requests).toHaveLength(2);
		expect(server.requests[1].rawBody).toContain("retained-message");
		expect(server.requests[1].rawBody).toContain(`/${command}`);
		expect(server.requests[1].rawBody).not.toContain("audit.txt");
	},
	30000,
);
