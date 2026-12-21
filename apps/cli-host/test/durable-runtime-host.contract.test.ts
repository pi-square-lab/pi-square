import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { RpcSessionInitialization } from "@tengen/coding-agent/rpc";
import { afterEach, expect, it, vi } from "vitest";
import { createCliCodingAgentBootstrap } from "../src/coding-agent-bootstrap.js";
import { type CliDurableOptions, startCliDurableRuntime } from "../src/durable/cli-runtime.js";
import { createCliRuntimeSessionCatalog } from "../src/rpc/cli-session-format-compatibility.js";
import {
	preparePrintRuntimeHost,
	prepareRpcRuntimeHost,
	type RpcRuntimeHostReady,
} from "../src/rpc/runtime-host/runtime-host.js";

const entry = resolve(import.meta.dirname, "../../../packages/coding-agent/test/durable-backend/process-entry.ts");
const hosts = new Set<RpcRuntimeHostReady>();
let runtime: Awaited<ReturnType<typeof startCliDurableRuntime>> | undefined;
let cwd: string;

afterEach(async () => {
	try {
		for (const host of hosts) await host.capabilities.dispose();
	} finally {
		hosts.clear();
		try {
			await runtime?.close();
		} finally {
			runtime = undefined;
			vi.unstubAllEnvs();
			if (cwd) await rm(cwd, { recursive: true, force: true });
		}
	}
});

async function fixture(approve?: CliDurableOptions["approve"]) {
	cwd = await mkdtemp(join(import.meta.dirname, ".process-"));
	for (const key of ["HOME", "USERPROFILE", "TENGEN_HOME"]) vi.stubEnv(key, cwd);
	vi.stubEnv("TENGEN_KNOWLEDGE_DISABLED", "1");
	const agentDir = join(cwd, "agent");
	const conversationDir = join(cwd, "sessions");
	await mkdir(agentDir);
	await writeFile(
		join(agentDir, "models.json"),
		JSON.stringify({
			providers: {
				offline: {
					baseUrl: "https://example.invalid",
					api: "openai-responses",
					models: [
						{
							id: "fixed",
							name: "Offline",
							reasoning: false,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 32000,
							maxTokens: 1024,
						},
					],
				},
			},
		}),
	);
	const sessionCatalog = createCliRuntimeSessionCatalog({ cwd, agentDir, sessionDir: conversationDir });
	const scope = { family: "family", subject: "sandbox", revision: "v1", agentId: "agent", cwd };
	const binding: CliDurableOptions = {
		executionMode: "sandbox",
		directory: conversationDir,
		scope,
		resolveScope: (family) => (["family", "shared-1"].includes(family) ? { ...scope, family } : undefined),
		host: entry,
		worker: entry,
		approve,
	};
	async function options(args: string[] = [], id = scope.family) {
		const bootstrap = await createCliCodingAgentBootstrap({ args: ["--mode", "rpc", ...args], cwd, agentDir });
		const model = bootstrap.modelRegistry.getAll()[0];
		bootstrap.authStorage.setRuntimeApiKey(model.provider, "control-only-placeholder");
		bootstrap.settingsManager.setDefaultModelAndProvider(model.provider, model.id);
		return { bootstrap, conversationDir, sessionCatalog, createSessionId: () => id };
	}
	async function open(args: string[], id: string, newSessions: "kernel" | "durable" = "durable") {
		const result = await prepareRpcRuntimeHost({
			...(await options(args, id)),
			durable: runtime && { runtime, newSessions },
		});
		if (result.kind !== "rpc") throw new Error("Expected RPC session");
		hosts.add(result);
		await result.capabilities.initialize({
			uiContext: {} as RpcSessionInitialization["uiContext"],
			onShutdownRequested: vi.fn(),
			onExtensionError: vi.fn(),
		});
		return result;
	}
	return { binding, open, options, conversationDir };
}

it("正常 RPC 默认仍是 Kernel，受信混合目录复用原 JSONL 和锁；不接受降权或工具覆盖", async () => {
	const { binding, open, options, conversationDir } = await fixture();
	await expect(startCliDurableRuntime({ ...binding, executionMode: "full-access" })).rejects.toThrow("sandbox");
	const fresh = await open([], "native");
	const path = fresh.session.sessionPath!;
	expect(path).toMatch(/\.conversation\.jsonl$/);
	await fresh.capabilities.dispose();
	runtime = await startCliDurableRuntime(binding);
	await expect(
		prepareRpcRuntimeHost({ ...(await options()), conversationDir: cwd, durable: { runtime } }),
	).rejects.toThrow("root mismatch");
	const restored = await open(["--session", path], "unused");
	expect(restored.session.sessionId).toBe("native");
	expect(restored.capabilities.bash).toBeUndefined();
	await expect(open(["--session", path], "unused")).rejects.toMatchObject({ code: "SESSION_LOCKED" });
	await restored.capabilities.dispose();
	const legacy = join(conversationDir, "legacy.jsonl");
	const source = `${JSON.stringify({ type: "session", version: 3, id: "old", timestamp: "2026-01-01T00:00:00.000Z", cwd })}\n`;
	await writeFile(legacy, source);
	const imported = await open(["--session", legacy], "unused");
	expect(imported.session.sessionId).toMatch(/^legacy-import-/);
	expect(await readFile(legacy, "utf8")).toBe(source);
	await expect(open(["--no-tools"], "family")).rejects.toThrow("Unsupported CLI override");
	await expect(open(["--enable-host-bridge"], "family")).rejects.toThrow("plain RPC");
	await expect(
		preparePrintRuntimeHost({ ...(await options(["--mode", "text"])), durable: { runtime } }),
	).rejects.toThrow("plain RPC");
}, 30000);

it("受信普通 RPC 复用进程，裁决绑定原族，拒绝无效果，批准仅写一次；按原路径和 continue 重开", async () => {
	const approvals: string[] = [];
	const { binding, open } = await fixture(async (item, family) => {
		approvals.push(`${family}:${item.target}`);
		return family === "shared-1" && item.target === "file:fixed:v1";
	});
	runtime = await startCliDurableRuntime(binding);
	const first = await open([], "family");
	const path = first.session.sessionPath!;
	expect(first.capabilities.profile.commands).not.toContain("bash");
	expect(first.capabilities.model).toBeUndefined();
	await expect(first.capabilities.session!.newSession()).rejects.toThrow("Unsupported controlled CLI");
	await expect(first.capabilities.session!.exportHtml(join(cwd, "export.html"))).rejects.toThrow(
		"Unsupported controlled CLI",
	);
	await expect(first.capabilities.state!.readState()).rejects.toThrow("Unsupported controlled CLI");
	const events: unknown[] = [];
	const unsubscribe = first.capabilities.subscribe((event) => events.push(event));
	await first.capabilities.turn!.prompt("inspect", { source: "rpc" });
	unsubscribe();
	expect(events).toContainEqual({ type: "agent_end" });
	expect(first.capabilities.state!.readMessages()).toContainEqual(
		expect.objectContaining({ role: "toolResult", isError: true }),
	);
	await expect(readFile(join(cwd, "effects"))).rejects.toMatchObject({ code: "ENOENT" });
	await first.capabilities.dispose();
	const second = await open([], "shared-1");
	await second.capabilities.turn!.prompt("publish_sample", { source: "rpc" });
	expect(await readFile(join(cwd, "published"), "utf8")).toBe("committed");
	expect(approvals).toEqual(["family:sample:v1", "shared-1:file:fixed:v1"]);
	await second.capabilities.session!.setName("verified");
	expect(second.capabilities.session!.readStats()).toMatchObject({ sessionId: "shared-1", totalMessages: 4 });
	expect(second.capabilities.session!.readLastAssistantText()).toContain("published");
	const messages = second.capabilities.state!.readMessages();
	expect(JSON.stringify(messages)).toContain("published");
	expect(JSON.stringify(messages)).not.toMatch(/control-only-placeholder|host-only-value/);
	await second.capabilities.dispose();
	const latest = await open(["--continue"], "unused", "kernel");
	expect(latest.session.sessionId).toBe("shared-1");
	expect(latest.session.readName()).toBe("verified");
	expect(latest.capabilities.state!.readMessages()).toEqual(messages);
	await latest.capabilities.dispose();
	const original = await open(["--session", path], "unused", "kernel");
	expect(original.session.sessionId).toBe("family");
	expect(JSON.stringify(original.capabilities.state!.readMessages())).not.toContain("publish_sample");
	expect((await readFile(join(cwd, "effects"), "utf8")).trim().split("\n")).toHaveLength(1);
}, 30000);

it("持锁会话由进程组提供目录，同一组可同时打开两个不同族", async () => {
	const { binding, open } = await fixture();
	runtime = await startCliDurableRuntime(binding);
	const first = await open([], "family");
	await first.capabilities.turn!.prompt("first-only inspect", { source: "rpc" });
	expect(first.capabilities.state!.readMessages()).toContainEqual(
		expect.objectContaining({ role: "toolResult", isError: true }),
	);
	await expect(readFile(join(cwd, "effects"))).rejects.toMatchObject({ code: "ENOENT" });
	const second = await open([], "shared-1");
	await second.capabilities.turn!.prompt("second-only", { source: "rpc" });
	expect(JSON.stringify(first.capabilities.state!.readMessages())).not.toContain("second-only");
	expect(JSON.stringify(second.capabilities.state!.readMessages())).not.toContain("first-only");
}, 30000);
