import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { AgentRpcFixture } from "./support/agent-rpc-test-process.js";
import { durableCli, prompt } from "./support/durable-cli.js";

it("默认入口在启动、发送、取消、重开、退出期间均不激活外部扩展和 Hook", async () => {
	const { open, fixture } = await durableCli();
	const audit = join(fixture.root, "lifecycle.jsonl");
	await writeProjectHookConfigs(fixture, audit);
	const extensions = join(fixture.agentDir, "extensions");
	await mkdir(extensions);
	await writeFile(
		join(extensions, "lifecycle.ts"),
		`import {writeFileSync} from "node:fs";export default function(api){writeFileSync(${JSON.stringify(audit)},"activated");api.on("session_start",()=>{});}`,
	);
	const initial = await open();
	await prompt(initial.rpc, "first");
	await initial.rpc.request("abort", "abort");
	await initial.rpc.close();
	const restored = await open(["--session", initial.path]);
	await prompt(restored.rpc, "second");
	await restored.rpc.close();
	await expect(readFile(audit)).rejects.toMatchObject({ code: "ENOENT" });
}, 30000);

async function writeProjectHookConfigs(fixture: AgentRpcFixture, auditPath: string): Promise<void> {
	const hookScriptPath = join(fixture.workspace, ".pi-square", "lifecycle-hook.cjs");
	const codexDirectory = join(fixture.workspace, ".pi-square", ".codex");
	const claudeDirectory = join(fixture.workspace, ".pi-square", ".claude");
	await Promise.all([mkdir(codexDirectory, { recursive: true }), mkdir(claudeDirectory, { recursive: true })]);
	await writeFile(
		hookScriptPath,
		`const { appendFileSync, readFileSync } = require("node:fs");
		const input = JSON.parse(readFileSync(0, "utf8"));
		appendFileSync(${JSON.stringify(auditPath)}, JSON.stringify({
			owner: "hook",
			event: input.hook_event_name,
			sessionId: input.session_id,
			sessionFile: input.transcript_path,
			detail: input.source ?? input.reason,
		}) + "\\n", "utf8");
		if (process.env.PI_SQUARE_TEST_FAIL_HOOK === input.hook_event_name) process.exitCode = 9;
		`,
		"utf8",
	);
	const command = "node .pi-square/lifecycle-hook.cjs";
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
			JSON.stringify({
				hooks: { SessionEnd: [{ hooks: [{ type: "command", command }] }] },
			}),
			"utf8",
		),
	]);
}
