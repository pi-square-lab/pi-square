import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ENV_SERVER_URL } from "@pi-square/coding-agent/config";
import { afterEach, expect, it, vi } from "vitest";
import { createCliCodingAgentBootstrap } from "../src/coding-agent-bootstrap.js";
import { createAgentRpcFixture } from "./support/agent-rpc-test-process.js";
import { useCliHome } from "./support/cli-home.js";

afterEach(() => {
	vi.unstubAllEnvs();
});

it("只使用本产品的授权文档，不迁入旧登录、项目密钥或历史头指向的目录", async () => {
	const fixture = await createAgentRpcFixture();
	try {
		useCliHome(fixture.root);
		// 显式提供隔离地址，避免首次启动把默认 serverUrl 补入旧设置。
		vi.stubEnv(ENV_SERVER_URL, "http://127.0.0.1:1");
		vi.stubEnv("PI_OFFLINE", "1");
		vi.stubEnv("PI_SKIP_VERSION_CHECK", "1");
		const auth = join(fixture.agentDir, "auth.json");
		await rm(auth);
		const old = new Map([
			["oauth.json", JSON.stringify({ untrusted: { refresh: "synthetic-refresh", access: "synthetic-access" } })],
			["settings.json", JSON.stringify({ apiKeys: { untrusted: "synthetic-old" }, transport: "sse" })],
			["old.jsonl", JSON.stringify({ type: "session", version: 3, cwd: fixture.workspace })],
		]);
		for (const [name, text] of old) await writeFile(join(fixture.agentDir, name), text);
		const models = join(fixture.agentDir, "models.json");
		const before = await readFile(models, "utf8");
		const open = () => createCliCodingAgentBootstrap({ args: ["--mode", "rpc"], cwd: fixture.workspace });
		const empty = await open();
		expect(empty.authStorage.get("untrusted")).toBeUndefined();
		expect(await readdir(fixture.agentDir)).not.toContain("sessions");
		await writeFile(auth, JSON.stringify({ test: { type: "api_key", key: "synthetic-new" } }));
		const configured = await open();
		expect(configured.authStorage.get("test")).toEqual({ type: "api_key", key: "synthetic-new" });
		expect(configured.authStorage.get("untrusted")).toBeUndefined();
		for (const [name, text] of old) expect(await readFile(join(fixture.agentDir, name), "utf8")).toBe(text);
		expect(await readFile(models, "utf8")).toBe(before);
	} finally {
		await fixture.dispose();
	}
});
