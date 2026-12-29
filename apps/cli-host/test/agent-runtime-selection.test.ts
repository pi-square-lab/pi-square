import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
	type AgentRpcExecutable,
	type AgentRpcFixture,
	type AgentRpcProcess,
	acquireAgentRpcExecutable,
	createAgentRpcFixture,
	readSessionFile,
	readSessionId,
	startAgentRpc,
} from "./support/agent-rpc-test-process.js";

const fixtures = new Set<AgentRpcFixture>();
const runningProcesses = new Set<AgentRpcProcess>();
let executable: AgentRpcExecutable;

beforeAll(async () => {
	executable = await acquireAgentRpcExecutable();
});

afterAll(async () => {
	await executable?.dispose();
});

afterEach(async () => {
	await Promise.all([...runningProcesses].map((process) => process.close()));
	runningProcesses.clear();
	await Promise.all([...fixtures].map((fixture) => fixture.dispose()));
	fixtures.clear();
});

describe("Agent Runtime production host", () => {
	it("普通 RPC 只执行随包文本协议，拒绝命令、插件和跨会话替换", async () => {
		const fixture = await createFixture();
		const rpc = startAgentRpc(executable, fixture, { enableHostBridge: false });
		runningProcesses.add(rpc);
		const state = await rpc.request("default-state", "get_state");
		const file = readSessionFile(state);
		expect(state).toMatchObject({
			success: true,
			data: { model: { provider: "test", id: "test-model" }, messageCount: 0 },
		});
		expect(file.endsWith("session.sqlite")).toBe(true);
		const outputPath = join(fixture.workspace, "unexpected.html");
		for (const command of [
			"bash",
			"switch_session",
			"new_session",
			"fork",
			"export_html",
			"get_commands",
			"set_auto_retry",
		]) {
			expect(
				await rpc.request(command, command, {
					command: "untrusted",
					outputPath,
					sessionPath: outputPath,
					entryId: "denied",
					enabled: false,
				}),
			).toMatchObject({ success: false });
		}
		expect(await rpc.request("name", "set_session_name", { name: "neutral-rpc" })).toMatchObject({ success: true });
		expect(await rpc.request("renamed-state", "get_state")).toMatchObject({
			data: { sessionName: "neutral-rpc", sessionFile: file },
		});
		expect(await rpc.request("messages", "get_messages")).toMatchObject({ success: true, data: { messages: [] } });
		expect(await rpc.request("stats", "get_session_stats")).toMatchObject({
			success: true,
			data: { sessionId: readSessionId(state), totalMessages: 0 },
		});
		await expect(stat(outputPath)).rejects.toMatchObject({ code: "ENOENT" });
		await rpc.close();
	}, 30000);

	it("runs fresh and resumed Runtime conversations through pure JSONL stdout and releases ownership", async () => {
		const fixture = await createFixture();
		const fresh = await startRpc(fixture);
		const freshState = await fresh.request("fresh-state", "get_state");
		expect(freshState).toMatchObject({
			id: "fresh-state",
			type: "response",
			command: "get_state",
			success: true,
			data: { sessionId: expect.any(String) },
		});
		const sessionFile = readSessionFile(freshState);
		const sessionId = readSessionId(freshState);
		expect(sessionFile.endsWith("session.sqlite")).toBe(true);
		expect((await stat(sessionFile)).size).toBeGreaterThan(0);
		await expect(fresh.request("abort-idle", "abort")).resolves.toMatchObject({
			id: "abort-idle",
			type: "response",
			command: "abort",
			success: true,
		});
		await expect(fresh.request("flush-disabled-memory", "flush_memory")).resolves.toMatchObject({
			id: "flush-disabled-memory",
			type: "response",
			command: "flush_memory",
			success: false,
		});

		await fresh.close();
		await expect(stat(`${sessionFile}.owner.lock`)).rejects.toMatchObject({ code: "ENOENT" });

		const resumed = await startRpc(fixture, ["--session", sessionFile]);
		const resumedState = await resumed.request("resumed-state", "get_state");
		expect(resumedState).toMatchObject({
			id: "resumed-state",
			type: "response",
			command: "get_state",
			success: true,
			data: { sessionId, sessionFile },
		});
		await resumed.close();

		const continued = await startRpc(fixture, ["--continue"]);
		const continuedState = await continued.request("continued-state", "get_state");
		expect(continuedState).toMatchObject({
			id: "continued-state",
			type: "response",
			command: "get_state",
			success: true,
			data: { sessionId, sessionFile },
		});
		await continued.close();
	}, 30_000);

	it("--cwd 必须精确确认启动目录，错误、缺参或重复均不分配会话", async () => {
		const fixture = await createFixture();
		for (const args of [
			["--cwd", fixture.root],
			["--cwd"],
			["--cwd", fixture.workspace, "--cwd", fixture.workspace],
			[`--cwd=${fixture.root}`],
		]) {
			const rejected = await startRpc(fixture, args);
			expect(await rejected.waitForExit()).toBe(1);
			expect(rejected.stderr).toContain("--cwd");
			expect(await readdir(fixture.conversationDir)).toEqual([]);
		}
		const verified = await startRpc(fixture, ["--cwd", fixture.workspace]);
		const state = await verified.request("verified", "get_state");
		expect(state).toMatchObject({ success: true, data: { messageCount: 0 } });
		expect(readSessionFile(state)).toContain(fixture.conversationDir);
	}, 30000);

	it("缺少、重复和混淆会话选择时不能将显式路径变为新建", async () => {
		const fixture = await createFixture();
		for (const args of [
			["--session"],
			["--session="],
			["--session-dir", fixture.workspace],
			["--session", "--continue"],
			["--session", "ignored", "--continue"],
		]) {
			const child = await startRpc(fixture, args);
			expect(await child.waitForExit()).toBe(1);
			expect(child.stderr).toContain("--session");
			expect(await readdir(fixture.conversationDir)).toEqual([]);
		}
	}, 30000);
	it("--continue 不声明未登记空目录", async () => {
		const fixture = await createFixture();
		const rpc = await startRpc(fixture, ["--continue"]);
		expect(await rpc.waitForExit()).toBe(1);
		expect(rpc.stderr).toContain("Unowned Durable root");
		expect(await readdir(fixture.conversationDir)).toEqual([]);
	});
	it.each(["-e", "--extension", "--extension="])("%s 不加载命令、工具或事件扩展", async (flag) => {
		const fixture = await createFixture();
		const marker = join(fixture.root, "activated");
		const extension = await writeFixtureExtension(
			fixture,
			"command.ts",
			`import {writeFileSync} from "node:fs";writeFileSync(${JSON.stringify(marker)},"loaded");`,
		);
		const rpc = await startRpc(fixture, flag.endsWith("=") ? [flag + extension] : [flag, extension]);
		expect(await rpc.waitForExit()).toBe(1);
		expect(rpc.stderr).toContain("External resources");
		await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
		expect(await readdir(fixture.conversationDir)).toEqual([]);
	});

	it("preserves the startup lock-conflict wire contract", async () => {
		const fixture = await createFixture();
		const owner = await startRpc(fixture);
		const ownerState = await owner.request("owner-state", "get_state");
		const sessionFile = readSessionFile(ownerState);

		const conflicting = await startRpc(fixture, ["--session", sessionFile]);
		const conflict = await conflicting.waitFor((frame) => frame.type === "response" && frame.command === "startup");
		expect(conflict).toMatchObject({
			type: "response",
			command: "startup",
			success: false,
			error: expect.stringContaining("already owned"),
			errorCode: "session_locked",
		});
		expect(await conflicting.waitForExit()).toBe(2);

		await owner.close();
	}, 30_000);

	it.each(["legacy.jsonl", "v2.conversation.jsonl", "other.sqlite"])("不读取或迁移 %s", async (name) => {
		const fixture = await createFixture();
		const file = join(fixture.conversationDir, name);
		const body = JSON.stringify({ version: 3, type: "session", id: "same", cwd: fixture.workspace });
		await writeFile(file, body);
		const rpc = await startRpc(fixture, ["--session", file]);
		const failure = await rpc.waitFor((frame) => frame.command === "startup");
		expect(failure).toMatchObject({ success: false, errorCode: "session_incompatible", sessionPath: file });
		expect(failure).not.toHaveProperty("sourceVersion");
		expect(await rpc.waitForExit()).toBe(2);
		expect(await readFile(file, "utf8")).toBe(body);
		expect(await readdir(fixture.conversationDir)).toEqual([name]);
	});
	it("模型地址变更后拒绝重新签发旧会话", async () => {
		const fixture = await createFixture();
		const rpc = await startRpc(fixture);
		const path = readSessionFile(await rpc.request("first", "get_state"));
		await rpc.close();
		const models = join(fixture.agentDir, "models.json");
		const before = await readFile(models, "utf8");
		await writeFile(models, before.replace("127.0.0.1:1", "127.0.0.1:2"));
		const changed = await startRpc(fixture, ["--session", path]);
		expect(await changed.waitForExit()).toBe(2);
		expect(changed.frames).toMatchObject([{ command: "startup", success: false, errorCode: "session_incompatible" }]);
		await writeFile(models, before);
		const restored = await startRpc(fixture, ["--session", path]);
		expect(readSessionFile(await restored.request("again", "get_state"))).toBe(path);
	}, 30_000);
});

async function createFixture(): Promise<AgentRpcFixture> {
	const fixture = await createAgentRpcFixture();
	fixtures.add(fixture);
	return fixture;
}

async function startRpc(fixture: AgentRpcFixture, extraArgs: readonly string[] = []): Promise<AgentRpcProcess> {
	const process = startAgentRpc(executable, fixture, { extraArgs });
	runningProcesses.add(process);
	return process;
}

async function writeFixtureExtension(fixture: AgentRpcFixture, name: string, source: string): Promise<string> {
	const extensionPath = join(fixture.root, name);
	await writeFile(extensionPath, source, "utf8");
	return extensionPath;
}
