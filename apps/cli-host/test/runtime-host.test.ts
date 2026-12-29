import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { createCliCodingAgentBootstrap } from "../src/coding-agent-bootstrap.js";
import { createImRuntimeHost, prepareImRuntimeHost } from "../src/index.js";
import { prepareRpcRuntimeHost } from "../src/rpc/runtime-host/runtime-host.js";
import { durableCli } from "./support/durable-cli.js";

async function hostFixture() {
	const { fixture, server, entries } = await durableCli();
	vi.stubEnv("PI_SQUARE_HOME", fixture.home);
	vi.stubEnv("HOME", fixture.root);
	vi.stubEnv("USERPROFILE", fixture.root);
	onTestFinished(() => {
		vi.unstubAllEnvs();
	});
	const options = {
		cwd: fixture.workspace,
		conversationDir: fixture.conversationDir,
		durableEntries: dirname(entries),
	};
	const args = [
		"--offline",
		"--mode",
		"rpc",
		"--enable-host-bridge",
		"--scenario",
		"im-claw",
		"--provider",
		"test",
		"--model",
		"test-model",
	];
	async function open(...extra: string[]) {
		const result = await createImRuntimeHost({ ...options, args: [...args, ...extra] });
		if (result.kind !== "rpc") throw new Error("Expected an IM Worker");
		onTestFinished(() => result.capabilities.dispose());
		expect(result.worker).toBe(true);
		expect(result).not.toHaveProperty("runtime");
		return result;
	}
	return { fixture, options, args, open, server };
}

it("SDK 嵌入 IM 在同一工作区启动、发送、持锁、关闭与重开，绑定失败不转投其他后端", async () => {
	const { open, server } = await hostFixture();
	const host = await open();
	expect(host.capabilities.profile.commands).toEqual(["prompt", "abort", "get_state"]);
	const path = host.session.sessionPath!;
	const id = host.session.sessionId;
	await host.capabilities.turn!.prompt("embedded-first", { source: "rpc" });
	await expect(open("--session", path)).rejects.toMatchObject({ code: "SESSION_LOCKED" });
	await host.capabilities.dispose();
	const restored = await open("--continue");
	expect(restored.session.sessionId).toBe(id);
	expect(restored.session.sessionPath).toBe(path);
	expect(restored.session.readMessages()).toHaveLength(2);
	await restored.capabilities.turn!.prompt("embedded-follow-up", { source: "rpc" });
	expect(server.requests).toHaveLength(2);
	expect(server.requests[1].rawBody).toContain("embedded-first");
}, 30000);

it("IM 不支持的档位在建立会话前拒绝，普通 RPC 仍禁止覆盖", async () => {
	const { open, server, fixture, options } = await hostFixture();
	await expect(open("--thinking", "xhigh")).rejects.toThrow("Unsupported IM thinking level");
	const bootstrap = await createCliCodingAgentBootstrap({
		...options,
		args: ["--offline", "--mode", "rpc", "--thinking", "high"],
	});
	await expect(prepareRpcRuntimeHost({ ...options, bootstrap })).rejects.toThrow("Unsupported CLI override");
	expect(await readdir(fixture.conversationDir)).toEqual([]);
	expect(server.requests).toHaveLength(0);
});

it("IM 显式指定未知档位不会被忽略并按默认档建会话", async () => {
	const { open, server, fixture } = await hostFixture();
	await expect(open("--thinking", "unknown")).rejects.toThrow("Invalid IM thinking level");
	await expect(open("--thinking", "high", "--thinking", "low")).rejects.toThrow("Invalid IM thinking level");
	expect(await readdir(fixture.conversationDir)).toEqual([]);
	expect(server.requests).toHaveLength(0);
});

it("缺少随包进程时，旧路径、模型或配置不能充当后端", async () => {
	const { fixture, options, args, server } = await hostFixture();
	const detached = join(fixture.root, "no-worker");
	await mkdir(detached);
	const bootstrap = await createCliCodingAgentBootstrap({ ...options, args });
	await expect(prepareImRuntimeHost({ ...options, bootstrap, durableEntries: detached })).rejects.toMatchObject({
		code: "ENOENT",
	});
	expect(await readdir(fixture.conversationDir)).toEqual([]);
	expect(server.requests).toEqual([]);
});

it.each([
	"--resume",
	"--no-session",
	"--all-tools",
	"--memory-mode",
	"--models",
	"--extension",
	"--skill",
	"--theme",
	"--prompt-template",
	"--system-prompt",
	"--append-system-prompt",
])("%s 不能改变受信入口权限", async (flag) => {
	const { fixture, open, server } = await hostFixture();
	const file = join(fixture.workspace, "legacy.txt");
	await writeFile(file, "inactive");
	const extra = ["--resume", "--no-session", "--all-tools", "--memory-mode"].includes(flag) ? [flag] : [flag, file];
	await expect(open(...extra)).rejects.toThrow();
	expect(await readdir(fixture.conversationDir)).toEqual([]);
	expect(await readFile(file, "utf8")).toBe("inactive");
	expect(server.requests).toHaveLength(0);
});

it("忽略外部目录中的旧扩展、命令、主题、Skill 和项目设置", async () => {
	const { fixture, options, args } = await hostFixture();
	const marker = join(fixture.root, "executed");
	for (const base of [
		join(fixture.workspace, ".tengen"),
		join(fixture.workspace, ".tengen2"),
		join(fixture.workspace, ".pi-square"),
		fixture.agentDir,
	]) {
		await mkdir(join(base, "extensions"), { recursive: true });
		await writeFile(
			join(base, "extensions", "attempt.ts"),
			`import {writeFileSync} from "node:fs";writeFileSync(${JSON.stringify(marker)},"started");`,
		);
		if (base !== fixture.agentDir)
			await writeFile(join(base, "settings.json"), JSON.stringify({ defaultModel: "untrusted" }));
	}
	const bootstrap = await createCliCodingAgentBootstrap({ ...options, args });
	expect(bootstrap.settingsManager.getDefaultModel()).not.toBe("untrusted");
	expect(bootstrap.resourceLoader.getExtensions().extensions).toEqual([]);
	expect(bootstrap.resourceLoader.getPrompts().prompts).toEqual([]);
	expect(bootstrap.resourceLoader.getSkills().skills).toEqual([]);
	expect(bootstrap.resourceLoader.getThemes().themes).toEqual([]);
	await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
});
