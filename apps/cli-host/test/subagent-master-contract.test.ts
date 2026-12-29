import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { defaultSubagentSettings } from "@pi-square/coding-agent/session-extensions";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { readCliSubagentCatalog } from "../src/rpc/runtime-host/subagent-catalog.js";
import { acquireAgentRpcExecutable, createAgentRpcFixture, startAgentRpc } from "./support/agent-rpc-test-process.js";
import {
	startOpenAiResponsesTestServer,
	textResponseEvents,
	toolCallResponseEvents,
} from "./support/openai-responses-test-server.js";

function toolNames(tools: unknown[] | undefined): string[] {
	return z
		.array(z.object({ name: z.string() }))
		.parse(tools ?? [])
		.map(({ name }) => name);
}

describe("CLI RPC ordinary subagents", () => {
	it("only uses defaults when the file is missing and never rewrites invalid settings", async () => {
		const fixture = await createAgentRpcFixture();
		try {
			const path = join(fixture.agentDir, "subagents.json");
			expect(readCliSubagentCatalog(fixture.agentDir)).toEqual({ settings: defaultSubagentSettings(), plugins: [] });
			await expect(readFile(path, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
			for (const content of [
				"{",
				JSON.stringify({ ...defaultSubagentSettings(), schemaVersion: 2 }),
				JSON.stringify({ ...defaultSubagentSettings(), maxConcurrent: 0 }),
			]) {
				await writeFile(path, content, "utf8");
				expect(() => readCliSubagentCatalog(fixture.agentDir)).toThrow("Invalid subagents.json");
				expect(await readFile(path, "utf8")).toBe(content);
			}
		} finally {
			await fixture.dispose();
		}
	});

	it.each([[], ["--no-tools"], ["--tools", "read"]].map((extraArgs) => ({ extraArgs })))(
		"respects default disclosure and explicit tool opt-out $extraArgs",
		async ({ extraArgs }) => {
			const executable = await acquireAgentRpcExecutable();
			const server = await startOpenAiResponsesTestServer(() => ({
				kind: "events",
				events: textResponseEvents("done"),
			}));
			const fixture = await createAgentRpcFixture({ baseUrl: server.baseUrl, contextWindow: 128000 });
			const rpc = startAgentRpc(executable, fixture, { enableHostBridge: false, scenario: "cli", extraArgs });
			try {
				if (extraArgs.includes("--tools")) {
					expect(await rpc.waitForExit()).toBe(1);
					expect(server.requests).toHaveLength(0);
					return;
				}
				await rpc.request("simple", "prompt", { message: "A simple request" });
				await rpc.waitFor((frame) => frame.type === "agent_end");
				expect(server.requests).toHaveLength(1);
				const names = toolNames(server.requests[0].body.tools);
				expect(names).not.toContain("spawn_agent");
				expect(names).not.toContain("dispatch_workflows");
				expect(server.requests[0].rawBody).not.toContain("subagent_master");
				expect(names).toEqual([]);
			} finally {
				await rpc.close();
				await fixture.dispose();
				await server.dispose();
				await executable.dispose();
			}
		},
		30000,
	);

	it("本地目录与模型请求都不能替代显式子任务租约", async () => {
		const { open, start, server, fixture } = await durableCli(() => ({
			kind: "events",
			events: toolCallResponseEvents("subagent_master", { action: "dispatch", tasks: [{ prompt: "secret-child" }] }),
		}));
		const settings = defaultSubagentSettings();
		settings.overrides.reviewer = { instructions: "PRIVATE_ROLE_MARKER" };
		const path = join(fixture.agentDir, "subagents.json");
		await writeFile(path, JSON.stringify(settings));
		const widened = start(["--all-tools"]);
		expect(await widened.waitForExit()).toBe(1);
		const { rpc } = await open();
		await prompt(rpc, "normal-request");
		expect(server.requests).toHaveLength(1);
		expect(server.requests[0].rawBody).not.toContain("PRIVATE_ROLE_MARKER");
		expect(await readFile(path, "utf8")).toBe(JSON.stringify(settings));
	}, 30000);
});

import { durableCli, prompt } from "./support/durable-cli.js";
