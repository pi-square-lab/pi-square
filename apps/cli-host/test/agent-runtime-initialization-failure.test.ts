import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { AgentRpcFixture } from "./support/agent-rpc-test-process.js";
import { durableCli, prompt } from "./support/durable-cli.js";

it.each(["healthy", "failed"])(
	"启动失败不执行 %s MCP、Hook、扩展；再次启动不受影响",
	async (mode) => {
		const { open, start, fixture, server } = await durableCli();
		const auditPath = join(fixture.root, "initialization-lifecycle.jsonl");
		const pidPath = join(fixture.root, "mcp.pid");
		await writeProjectHookConfigs(fixture, auditPath);
		await (mode === "healthy" ? writeHealthyMcpServer : writeFailingMcpServer)(fixture, pidPath);
		const extensionPath = await writeFailingExtension(fixture, auditPath);
		const failed = start(["--extension", extensionPath]);
		expect(await failed.waitForExit()).toBe(1);
		expect(failed.stderr).toContain("External resources");
		expect(await readdir(fixture.conversationDir)).toEqual([]);
		expect(server.requests).toHaveLength(0);
		const restarted = await open();
		await prompt(restarted.rpc, "restart");
		expect(await restarted.rpc.close()).toBe(0);
		const resumed = await open(["--session", restarted.path]);
		expect(resumed.state.data?.messageCount).toBe(2);
		await resumed.rpc.close();
		expect(server.requests).toHaveLength(1);
		await expect(readFile(pidPath)).rejects.toMatchObject({ code: "ENOENT" });
		await expect(readFile(auditPath)).rejects.toMatchObject({ code: "ENOENT" });
	},
	30000,
);

async function writeFailingExtension(fixture: AgentRpcFixture, auditPath: string): Promise<string> {
	const extensionPath = join(fixture.root, "initialization-failure-extension.ts");
	await writeFile(
		extensionPath,
		`import { appendFileSync } from "node:fs";
		const auditPath = ${JSON.stringify(auditPath)};
		function record(event) {
			appendFileSync(auditPath, JSON.stringify({ owner: "extension", event: event.type }) + "\\n", "utf8");
		}
		export default function(pi) {
			pi.on("session_start", async (event) => record(event));
			pi.on("session_shutdown", async (event) => record(event));
			pi.on("resources_discover", async () => ({ skillPaths: [null] }));
		}`,
		"utf8",
	);
	return extensionPath;
}

async function writeProjectHookConfigs(fixture: AgentRpcFixture, auditPath: string): Promise<void> {
	const hookScriptPath = join(fixture.workspace, ".pi-square", "initialization-hook.cjs");
	const codexDirectory = join(fixture.workspace, ".pi-square", ".codex");
	const claudeDirectory = join(fixture.workspace, ".pi-square", ".claude");
	await Promise.all([mkdir(codexDirectory, { recursive: true }), mkdir(claudeDirectory, { recursive: true })]);
	await writeFile(
		hookScriptPath,
		`const { appendFileSync, readFileSync } = require("node:fs");
		const input = JSON.parse(readFileSync(0, "utf8"));
		appendFileSync(${JSON.stringify(auditPath)}, JSON.stringify({ owner: "hook", event: input.hook_event_name }) + "\\n", "utf8");`,
		"utf8",
	);
	const command = "node .pi-square/initialization-hook.cjs";
	await Promise.all([
		writeFile(
			join(codexDirectory, "hooks.json"),
			JSON.stringify({
				hooks: { SessionStart: [{ hooks: [{ type: "command", command, commandWindows: command }] }] },
			}),
			"utf8",
		),
		writeFile(
			join(claudeDirectory, "settings.json"),
			JSON.stringify({ hooks: { SessionEnd: [{ hooks: [{ type: "command", command }] }] } }),
			"utf8",
		),
	]);
}

async function writeHealthyMcpServer(fixture: AgentRpcFixture, pidPath: string): Promise<void> {
	const serverPath = join(fixture.root, "initialization-mcp-server.mjs");
	await writeFile(
		serverPath,
		`import { writeFileSync } from "node:fs";
		import { createInterface } from "node:readline";
		writeFileSync(${JSON.stringify(pidPath)}, String(process.pid), "utf8");
		const lines = createInterface({ input: process.stdin });
		for await (const line of lines) {
			const request = JSON.parse(line);
			if (!Object.hasOwn(request, "id")) continue;
			const result = request.method === "initialize"
				? { protocolVersion: request.params?.protocolVersion ?? "2024-11-05", capabilities: {}, serverInfo: { name: "initialization-audit", version: "1" } }
				: {};
			process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\\n");
		}`,
		"utf8",
	);
	await writeMcpConfig(fixture, serverPath);
}

async function writeFailingMcpServer(fixture: AgentRpcFixture, pidPath: string): Promise<void> {
	const serverPath = join(fixture.root, "failing-mcp-server.mjs");
	await writeFile(
		serverPath,
		`import { writeFileSync } from "node:fs";
		writeFileSync(${JSON.stringify(pidPath)}, String(process.pid), "utf8");
		process.stdin.resume();
		process.stdin.once("end", () => process.exit(0));
		process.stdout.write("invalid-json\\n");
		setInterval(() => {}, 1000);`,
		"utf8",
	);
	await writeMcpConfig(fixture, serverPath);
}

async function writeMcpConfig(fixture: AgentRpcFixture, serverPath: string): Promise<void> {
	await writeFile(
		join(fixture.agentDir, "mcp.json"),
		JSON.stringify({
			mcpServers: {
				initialization_audit: { command: process.execPath, args: [serverPath], startupTimeout: 10_000 },
			},
		}),
		"utf8",
	);
}
