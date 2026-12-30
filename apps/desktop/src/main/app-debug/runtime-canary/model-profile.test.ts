import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { readStorageHomeId } from "@pi-square/action-rpc";
import { completeSimple } from "@pi-square/ai";
import { AuthStorage, createCodingAgentModelRuntime } from "@pi-square/coding-agent/host-services";
import { nodeSyncTextFileSource } from "@pi-square/runtime-node/host";
import { expect, it, onTestFinished, vi } from "vitest";
import { CredentialVault } from "../../credentials/credential-vault.js";
import { DesktopModelCredentialStore } from "../../models/model-credential-store.js";
import {
	RUNTIME_CANARY_FIRST_PROMPT,
	RUNTIME_CANARY_MODEL_ID,
	RUNTIME_CANARY_MODEL_KEY,
	RUNTIME_CANARY_MODEL_PROVIDER,
} from "./contracts.js";
import { prepareCanaryModel } from "./model-profile.js";
import { startRuntimeCanaryProvider } from "./provider.js";

vi.mock("electron", () => ({ safeStorage: {} }));
vi.mock("../../logger.js", () => ({ getAppLogger: () => ({ warn: vi.fn() }) }));

async function createFixture() {
	const scratch = resolve(import.meta.dirname, "../../../../../../.tmp");
	mkdirSync(scratch, { recursive: true });
	const root = mkdtempSync(join(realpathSync(scratch), "canary-profile-"));
	onTestFinished(() => {
		vi.unstubAllEnvs();
		rmSync(root, { recursive: true, force: true, maxRetries: 3 });
	});
	const workspaceId = "aabb0011";
	const fresh = join(root, "pi-square-ui-verification", workspaceId, "fresh");
	const directory = join(fresh, "runtime-canary", `1234567890000-${process.pid}`);
	mkdirSync(directory, { recursive: true });
	const provider = await startRuntimeCanaryProvider(directory);
	onTestFinished(() => provider.close());
	const { piSquareHome: home, agentDir } = provider.fixture;
	vi.stubEnv("PI_SQUARE_HOME", home);
	vi.stubEnv("PI_SQUARE_CODING_AGENT_DIR", agentDir);
	const state = {
		profile: "fresh",
		workspaceId,
		hostPid: process.pid,
		desktopPid: process.pid,
		desktopGeneration: 1,
		cdpPort: 1234,
		runtimeCanary: {
			...provider.fixture,
			providerPid: process.pid,
			exitReportPath: join(directory, "host-exit.json"),
			restartRequestPath: join(directory, "restart-request.json"),
			restartReportPath: join(directory, "restart-report.json"),
		},
	};
	const publish = () => writeFileSync(join(fresh, "host.json"), JSON.stringify(state));
	publish();
	const env = {
		PI_SQUARE_HOME: home,
		PI_SQUARE_CODING_AGENT_DIR: agentDir,
		PI_SQUARE_DESKTOP_USER_DATA_DIR: join(home, "electron-user-data"),
		PI_SQUARE_CONFIG_DIR: `.pi-square-ui-fresh-${workspaceId}`,
		PI_SQUARE_UI_VERIFICATION: "1",
		PI_SQUARE_DESKTOP_RUNTIME_CANARY: "1",
		PI_SQUARE_DESKTOP_DEV_URL: "http://127.0.0.1:3020",
		PI_SQUARE_DEV_AUTO_APPROVE_ACTIONS: "0",
	};
	const createStore = () =>
		new DesktopModelCredentialStore(
			new CredentialVault(join(home, "desktop-app", "credentials"), {
				backend: "test",
				isAvailable: () => true,
				encrypt: (value) => Buffer.from(value).toString("base64"),
				decrypt: (data) => Buffer.from(data, "base64").toString(),
			}),
		);
	return {
		root,
		state,
		publish,
		env,
		createStore,
		home,
		models: join(agentDir, "models.json"),
		fixture: provider.fixture,
	};
}

it("Fresh 登记的默认模型通过 Desktop 的真实过滤器，不落盘明文或共用其他根的引用", async () => {
	const { home, models, fixture } = await createFixture();
	const { readModelsConfigSync, readDesktopModelRegistryText } = await import(
		"../../models/model-settings-service.js"
	);
	const config = readModelsConfigSync();
	expect(config.defaultModel).toBe(RUNTIME_CANARY_MODEL_KEY);
	expect(config.providers[RUNTIME_CANARY_MODEL_PROVIDER]).toMatchObject({
		baseUrl: fixture.providerBaseUrl,
		credentialRef: `canary-${readStorageHomeId(home)}`,
		useProxy: false,
		autoVersionPath: false,
	});
	expect(readFileSync(models, "utf8")).not.toContain("apiKey");
	expect(JSON.parse(readDesktopModelRegistryText(models))).toEqual(config);
	expect(() => readFileSync(join(fixture.agentDir, "auth.json"))).toThrow(/ENOENT/);
});

it("首代经同意才写入独立保险库，后续只查原引用，移除后不自动补发", async () => {
	const { home, root, env, state, models, publish, createStore, fixture } = await createFixture();
	const ref = `canary-${readStorageHomeId(home)}`;
	const prepare = (approve: boolean) =>
		prepareCanaryModel(false, root, env, createStore(), async (directory, endpoint) => {
			expect([directory, endpoint]).toEqual([home, fixture.providerBaseUrl]);
			return approve;
		});
	expect(await prepare(false)).toBe(false);
	expect(createStore().has(ref)).toBe(false);
	expect(await prepare(true)).toBe(true);
	const value = createStore().get(ref);
	expect(value).toMatch(/^synthetic-[a-f0-9-]{36}$/);
	await expect(prepare(true)).rejects.toThrow("Previous Canary");
	for (const generation of [2, 3, 4, 5]) {
		state.desktopGeneration = generation;
		publish();
		expect(await prepare(false)).toBe(true);
		expect(createStore().get(ref)).toBe(value);
	}
	const auth = AuthStorage.inMemory();
	const { readModelsConfigSync, readDesktopModelRegistryText } = await import(
		"../../models/model-settings-service.js"
	);
	createStore().syncToAuthStorage(auth, readModelsConfigSync().providers);
	const registry = createCodingAgentModelRuntime(auth, {
		builtInModels: [],
		modelsJsonPath: models,
		configFileSource: { exists: nodeSyncTextFileSource.exists, read: readDesktopModelRegistryText },
	});
	const model = registry.find(RUNTIME_CANARY_MODEL_PROVIDER, RUNTIME_CANARY_MODEL_ID);
	if (!model || model.baseUrl !== fixture.providerBaseUrl || !value) throw new Error("Missing local Canary model");
	const reply = await completeSimple(
		model,
		{ messages: [{ role: "user", content: RUNTIME_CANARY_FIRST_PROMPT, timestamp: 1 }] },
		{ apiKey: value, maxRetries: 0 },
	);
	expect(reply.content).toMatchObject([{ type: "text", text: "DESKTOP_PROCESS_CANARY_FIRST" }]);
	for (const file of [models, fixture.requestLogPath]) expect(readFileSync(file, "utf8")).not.toContain(value);
	createStore().remove(ref);
	await expect(prepare(true)).rejects.toThrow("Missing Canary");
	expect(createStore().has(ref)).toBe(false);
});

it("拒绝打包版、非 Fresh、其他进程、外部地址、失效授权和不可用的安全存储", async () => {
	const { root, env, state, models, publish, createStore, home } = await createFixture();
	const vault = createStore();
	const approve = async (): Promise<boolean> => {
		throw new Error("Unexpected consent prompt");
	};
	const prepare = () => prepareCanaryModel(false, root, env, vault, approve);
	await expect(prepareCanaryModel(true, root, env, vault, approve)).rejects.toThrow("Fresh");
	await expect(
		prepareCanaryModel(false, root, { ...env, PI_SQUARE_CONFIG_DIR: ".pi-square-dev" }, vault, approve),
	).rejects.toThrow("Fresh");
	await expect(
		prepareCanaryModel(false, root, env, { isAvailable: () => false, has: () => false, set: vi.fn() }, approve),
	).rejects.toThrow("secure storage");
	state.desktopPid++;
	publish();
	await expect(prepare()).rejects.toThrow("Unbound");
	state.desktopPid--;
	const url = state.runtimeCanary.providerBaseUrl;
	state.runtimeCanary.providerBaseUrl = "https://provider.invalid";
	publish();
	await expect(prepare()).rejects.toThrow("endpoint");
	expect(vault.has(`canary-${readStorageHomeId(home)}`)).toBe(false);
	state.runtimeCanary.providerBaseUrl = url;
	publish();
	await expect(
		prepareCanaryModel(false, root, env, vault, async () => {
			writeFileSync(models, "{}");
			return true;
		}),
	).rejects.toThrow("Changed Canary");
	expect(vault.has(`canary-${readStorageHomeId(home)}`)).toBe(false);
});
