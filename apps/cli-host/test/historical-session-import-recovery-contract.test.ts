import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { durableCli } from "./support/durable-cli.js";

it.each(["locked", "conflicting-target", "pending-queue"])(
	"旧源 %s 不获取锁、不创建恢复目标、不重发",
	async (scenario) => {
		const { fixture, start, server } = await durableCli();
		const path = join(fixture.conversationDir, "legacy.jsonl");
		const old = JSON.stringify({ type: "session", version: 3, id: "native", cwd: fixture.workspace });
		const sidecar =
			scenario === "locked"
				? `${path}.lock`
				: scenario === "conflicting-target"
					? join(fixture.conversationDir, "native.conversation.jsonl")
					: `${path}.queue`;
		await writeFile(path, old);
		await writeFile(sidecar, "old-state");
		const before = await readdir(fixture.conversationDir);
		for (let attempt = 0; attempt < 2; attempt++) {
			const child = start(["--session", path]);
			expect(await child.waitForExit()).toBe(2);
			expect(child.frames).toMatchObject([
				{
					type: "response",
					command: "startup",
					success: false,
					errorCode: "session_incompatible",
					sessionPath: path,
				},
			]);
			expect(child.frames[0]).not.toHaveProperty("lockHolder");
			expect(child.frames[0]).not.toHaveProperty("sourceVersion");
		}
		expect(await readdir(fixture.conversationDir)).toEqual(before);
		expect(await readFile(path, "utf8")).toBe(old);
		expect(await readFile(sidecar, "utf8")).toBe("old-state");
		expect(server.requests).toHaveLength(0);
	},
	30000,
);
