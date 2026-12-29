import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { ensureSessionWorkingCwd, runningSessionCwd } from "./session-paths.js";

/**
 * 远程项目的 cwd 是 `ssh://<hostId>/<绝对路径>`。会话记录始终落在本机，但这个标识
 * 一路会流经若干本来只见过本地路径的函数——任何一处拿 node:path 去处理它，都会得到
 * 一个既不是远端路径、也不指向真实位置的本地路径。
 */
describe("会话路径对远程项目的处理", () => {
	it("不会为远程项目在本机建目录", async () => {
		// 拿 `ssh://…` 去 mkdir 会在进程目录下建出一个名叫 `ssh:` 的空目录。
		const scratch = await mkdtemp(join(tmpdir(), "pi-square-remote-cwd-"));
		onTestFinished(() => rm(scratch, { recursive: true, force: true }));
		const before = await readdir(scratch);

		await ensureSessionWorkingCwd("ssh://build-01/srv/app");

		expect(await readdir(scratch)).toEqual(before);
	});

	it("仍然为本地项目建目录", async () => {
		const scratch = await mkdtemp(join(tmpdir(), "pi-square-local-cwd-"));
		onTestFinished(() => rm(scratch, { recursive: true, force: true }));
		const target = join(scratch, "nested", "project");

		await ensureSessionWorkingCwd(target);

		expect(await readdir(join(scratch, "nested"))).toEqual(["project"]);
	});

	it("只采用当前受管写者给出的远程工作区，不从路径推导", async () => {
		const path = "session.sqlite";
		const active = { getRunningSessionPaths: () => [path], activeManagedCwd: () => "ssh://build-01/srv/app" };
		expect(await runningSessionCwd(active, path)).toBe("ssh://build-01/srv/app");
		expect(await runningSessionCwd(active, "another.sqlite")).toBeUndefined();
	});
});
