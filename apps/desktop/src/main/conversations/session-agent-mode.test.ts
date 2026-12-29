import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCodingAgentRuntimeSessionConfiguration } from "@pi-square/coding-agent/composition";
import { afterEach, describe, expect, it, vi } from "vitest";

/** 可变的 desktop-config 桩：模拟用户在新会话页改「默认工作模式」。 */
const desktopConfig: { defaultAgentMode: "work" | "coding"; defaultExecutionMode: string; experimental: object } = {
	defaultAgentMode: "work",
	defaultExecutionMode: "full-access",
	experimental: {},
};

vi.mock("../logger.js", () => ({
	getAppLogger: () => ({
		debug: () => undefined,
		error: () => undefined,
		info: () => undefined,
		warn: () => undefined,
	}),
}));

vi.mock("../ipc/fs.js", () => ({
	allowProjectRoot: () => undefined,
	readDesktopConfig: async () => desktopConfig,
}));

vi.mock("../plugins/plugin-catalog.js", () => ({
	pluginAgentContributionService: {
		buildRuntimeConfig: () => undefined,
	},
}));

import { resolveDesktopSessionConfig } from "./resolve-session-config.js";
import {
	LEGACY_SESSION_AGENT_MODE,
	readSessionAgentMode,
	recordSessionAgentMode,
	resolveAgentModeStorePath,
} from "./session-agent-mode-store.js";

const temporaryRoots: string[] = [];

async function createTemporaryRoot(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "pi-square-agent-mode-"));
	temporaryRoots.push(root);
	return root;
}

/** 模式索引不依赖正文；这里只提供服务已查权的会话位置。 */
function sessionFile(root: string, name: string) {
	return join(root, `${name}.sqlite`);
}

afterEach(async () => {
	desktopConfig.defaultAgentMode = "work";
	await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("会话级工作模式固化", () => {
	it.each([true, false])("拒绝已退役的宿主重发设置 automaticRetry=%s", async (automaticRetry) => {
		const old = { cwd: await createTemporaryRoot(), automaticRetry };
		await expect(resolveDesktopSessionConfig(old, "other", "interactive")).rejects.toThrow(/automaticRetry/);
		expect(() => parseCodingAgentRuntimeSessionConfiguration(old)).toThrow(/automaticRetry/);
	});

	it("允许内部会话显式跳过 Agent Skill 初始化", async () => {
		const root = await createTemporaryRoot();
		const resolved = await resolveDesktopSessionConfig(
			{ cwd: root, includeAgentSkills: false },
			"other",
			"interactive",
		);

		expect(resolved.includeAgentSkills).toBe(false);
		expect(
			parseCodingAgentRuntimeSessionConfiguration(resolved.config.agent?.sessionConfiguration).includeAgentSkills,
		).toBe(false);
		expect(resolved.config).not.toHaveProperty("includeAgentSkills");
	});

	it("旧文件不能参与模式恢复或写回", async () => {
		const cwd = await createTemporaryRoot();
		const sessionPath = join(cwd, "old.JSONL");
		await expect(resolveDesktopSessionConfig({ cwd, sessionPath }, "conversation", "interactive")).rejects.toThrow(
			"Unverified session path",
		);
		await expect(recordSessionAgentMode(sessionPath, "coding")).rejects.toThrow("Unverified session path");
	});

	it("改默认值只影响新会话，已有会话保持创建时的模式", async () => {
		const root = await createTemporaryRoot();

		const created = await resolveDesktopSessionConfig({ cwd: root }, "conversation", "interactive");
		expect(created.agentMode).toBe("work");
		const sessionPath = sessionFile(root, "existing");
		await recordSessionAgentMode(sessionPath, created.agentMode);

		desktopConfig.defaultAgentMode = "coding";

		const resumed = await resolveDesktopSessionConfig({ cwd: root, sessionPath }, "conversation", "interactive");
		expect(resumed.agentMode).toBe("work");
		expect(parseCodingAgentRuntimeSessionConfiguration(resumed.config.agent?.sessionConfiguration).agentMode).toBe(
			"work",
		);

		const fresh = await resolveDesktopSessionConfig({ cwd: root }, "conversation", "interactive");
		expect(fresh.agentMode).toBe("coding");
	});

	it("恢复会话读回创建时固化的模式，而不是当前默认值", async () => {
		const root = await createTemporaryRoot();
		desktopConfig.defaultAgentMode = "coding";
		const created = await resolveDesktopSessionConfig({ cwd: root }, "conversation", "interactive");
		const sessionPath = sessionFile(root, "coding-session");
		await recordSessionAgentMode(sessionPath, created.agentMode);

		desktopConfig.defaultAgentMode = "work";
		const resumed = await resolveDesktopSessionConfig({ cwd: root, sessionPath }, "conversation", "interactive");
		expect(resumed.agentMode).toBe("coding");
	});

	it("没有记录的历史会话按常量回落，不跟随当前默认值", async () => {
		const root = await createTemporaryRoot();
		const sessionPath = sessionFile(root, "legacy");
		desktopConfig.defaultAgentMode = "coding";

		const resumed = await resolveDesktopSessionConfig({ cwd: root, sessionPath }, "conversation", "interactive");
		expect(resumed.agentMode).toBe(LEGACY_SESSION_AGENT_MODE);
		expect(resumed.agentMode).toBe("work");
	});
});

describe("会话工作模式存储", () => {
	it("首次写入后不再被覆盖", async () => {
		const root = await createTemporaryRoot();
		const sessionPath = sessionFile(root, "pinned");

		await recordSessionAgentMode(sessionPath, "coding");
		await recordSessionAgentMode(sessionPath, "work");

		expect(await readSessionAgentMode(sessionPath)).toBe("coding");
	});

	it("同目录多会话各自独立，索引与会话文件同级", async () => {
		const root = await createTemporaryRoot();
		const first = sessionFile(root, "a");
		const second = sessionFile(root, "b");

		await recordSessionAgentMode(first, "coding");
		await recordSessionAgentMode(second, "work");

		expect(await readSessionAgentMode(first)).toBe("coding");
		expect(await readSessionAgentMode(second)).toBe("work");
		const raw: unknown = JSON.parse(await readFile(resolveAgentModeStorePath(first), "utf8"));
		expect(raw).toEqual({ "a.sqlite": "coding", "b.sqlite": "work" });
	});

	it("索引损坏或非法值时按无记录处理", async () => {
		const root = await createTemporaryRoot();
		const sessionPath = sessionFile(root, "broken");
		await writeFile(resolveAgentModeStorePath(sessionPath), "{ not json", "utf8");

		expect(await readSessionAgentMode(sessionPath)).toBeUndefined();

		await writeFile(resolveAgentModeStorePath(sessionPath), JSON.stringify({ "broken.sqlite": "plan" }), "utf8");
		expect(await readSessionAgentMode(sessionPath)).toBeUndefined();
	});
});
