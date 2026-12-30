import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCliCodingAgentBootstrap } from "../src/coding-agent-bootstrap.js";
import { useCliHome } from "./support/cli-home.js";

const temporaryDirectories: string[] = [];
const originalOffline = process.env.PI_OFFLINE;
const originalSkipVersionCheck = process.env.PI_SKIP_VERSION_CHECK;

afterEach(async () => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	await Promise.all(
		temporaryDirectories.splice(0).map((directory) => rm(directory, { force: true, recursive: true })),
	);
	restoreEnvironment("PI_OFFLINE", originalOffline);
	restoreEnvironment("PI_SKIP_VERSION_CHECK", originalSkipVersionCheck);
});

describe("CLI Coding Agent bootstrap", () => {
	it.each([
		{ offline: false, override: false },
		{ offline: true, override: false },
		{ offline: false, override: true },
		{ offline: true, override: true },
	])("启动和选模不使用旧服务配置 %j", async ({ offline, override }) => {
		const args = offline ? ["--offline"] : [];
		const root = await mkdtemp(join(tmpdir(), "cli-bootstrap-local-"));
		temporaryDirectories.push(root);
		const { agentDir } = useCliHome(root);
		await mkdir(agentDir, { recursive: true });
		const path = join(agentDir, "settings.json");
		const settings = JSON.stringify({ serverUrl: "https://retired.invalid", serverToken: "synthetic" });
		await writeFile(path, settings);
		await writeFile(join(agentDir, "auth.json"), JSON.stringify({ local: { type: "api_key", key: "fixture" } }));
		vi.stubEnv("PI_SQUARE_SERVER_URL", override ? "https://override.invalid" : undefined);
		const requests: string[] = [];
		vi.stubGlobal("fetch", async (input: string) => {
			requests.push(input);
			return new Response(null, { status: 401 });
		});
		const bootstrap = await createCliCodingAgentBootstrap({ args: [...args, "--list-models"], cwd: root });
		expect(await bootstrap.modelRegistry.getApiKeyForProvider("local")).toBe("fixture");
		expect(requests).toEqual([]);
		expect(await readFile(path, "utf8")).toBe(settings);
	});

	it("owns Node paths, offline environment and state storage", async () => {
		const root = await mkdtemp(join(tmpdir(), "cli-coding-agent-bootstrap-"));
		temporaryDirectories.push(root);
		const cwd = join(root, "workspace");
		const { agentDir } = useCliHome(root);
		vi.stubEnv("PI_SQUARE_CODING_AGENT_DIR", join(root, "ignored-agent"));
		vi.stubEnv("PI_PACKAGE_DIR", join(root, "ignored-package"));
		vi.stubEnv("PI_SQUARE_PACKAGE_DIR", join(root, "ignored-product-package"));
		await Promise.all([mkdir(cwd, { recursive: true }), mkdir(agentDir, { recursive: true })]);
		await writeFile(
			join(agentDir, "models.json"),
			JSON.stringify({
				providers: {
					test: {
						baseUrl: "https://example.test",
						api: "openai-responses",
						models: [
							{
								id: "plain-model",
								name: "Plain Model",
								reasoning: false,
								input: ["text"],
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
								contextWindow: 8_000,
								maxTokens: 1_000,
							},
						],
					},
				},
			}),
			"utf8",
		);

		await writeFile(join(agentDir, "settings.json"), JSON.stringify({ transport: "auto" }));
		const bootstrap = await createCliCodingAgentBootstrap({
			args: [
				"--offline",
				"--model",
				"test/plain-model",
				"--no-extensions",
				"--no-skills",
				"--no-prompt-templates",
				"--no-themes",
			],
			cwd,
		});

		expect(bootstrap).toMatchObject({ cwd, agentDir, parsed: { model: "test/plain-model" } });
		expect(process.env.PI_OFFLINE).toBe("1");
		expect(process.env.PI_SKIP_VERSION_CHECK).toBe("1");
		expect(bootstrap.settingsManager.getServerUrl()).toBeUndefined();
		expect(bootstrap.modelRegistry.find("test", "plain-model")).toMatchObject({
			api: "openai-responses",
			id: "plain-model",
		});
		expect(bootstrap.modelRegistry.find("test", "plain-model")?.transportPreference).toBeUndefined();
		expect(bootstrap.resourceLoader.getSkills()).toEqual({ skills: [], diagnostics: [] });
		const persistedSettings: unknown = JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8"));
		expect(persistedSettings).not.toHaveProperty("serverUrl");
		expect(persistedSettings).toMatchObject({ transport: "auto" });
		expect(bootstrap.resourceLoader.getExtensions().extensions).toEqual([]);
		await expect(
			createCliCodingAgentBootstrap({ args: ["--extension", join(root, "legacy.ts")], cwd, agentDir }),
		).rejects.toThrow(/External resources/);
	});
});

function restoreEnvironment(name: "PI_OFFLINE" | "PI_SKIP_VERSION_CHECK", value: string | undefined): void {
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}
