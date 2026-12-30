import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readStorageHomeId } from "@pi-square/action-rpc";
import type { ModelCredentialStore } from "../../models/model-credential-store.js";
import {
	RUNTIME_CANARY_MODEL_ID,
	RUNTIME_CANARY_MODEL_KEY,
	RUNTIME_CANARY_MODEL_PROVIDER,
	runtimeCanaryHostStateSchema,
} from "./contracts.js";
import { isCanaryProfile } from "./evidence.js";

export function canaryModels(home: string, baseUrl: string) {
	const endpoint = URL.parse(baseUrl);
	if (!endpoint?.port || baseUrl !== `http://127.0.0.1:${endpoint.port}` || endpoint.port === "0")
		throw new Error("Invalid Canary model endpoint");
	return {
		defaultModel: RUNTIME_CANARY_MODEL_KEY,
		providers: {
			[RUNTIME_CANARY_MODEL_PROVIDER]: {
				baseUrl,
				// 夹具只提供 /responses，不经过代理或默认追加的 /v1。
				useProxy: false,
				autoVersionPath: false,
				api: "openai-responses",
				credentialRef: `canary-${readStorageHomeId(home)}`,
				models: [
					{
						id: RUNTIME_CANARY_MODEL_ID,
						name: "Desktop Process Canary Model",
						reasoning: false,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 8000,
						maxTokens: 1000,
					},
				],
			},
		},
	};
}

function readProfileFile(path: string): unknown {
	const info = lstatSync(path);
	if (!info.isFile() || info.nlink !== 1 || realpathSync.native(path) !== path || info.size > 65536)
		throw new Error("Invalid Canary profile file");
	return JSON.parse(readFileSync(path, "utf8"));
}

// 只核对宿主公布的当前代；禁止从 argv、模型配置或 Renderer 指定要写入的凭据引用。
function binding(temp: string, env: NodeJS.ProcessEnv) {
	const id = env.PI_SQUARE_CONFIG_DIR!.slice(-8);
	const fresh = join(temp, "pi-square-ui-verification", id, "fresh");
	const state = runtimeCanaryHostStateSchema.parse(readProfileFile(join(fresh, "host.json")));
	const { piSquareHome: home, agentDir, providerBaseUrl, workspace } = state.runtimeCanary;
	const run = basename(dirname(home));
	if (
		state.profile !== "fresh" ||
		state.workspaceId !== id ||
		state.desktopPid !== process.pid ||
		state.desktopGeneration > 4 ||
		!/^\d+-\d+$/.test(run) ||
		!run.endsWith(`-${state.hostPid}`) ||
		home !== join(fresh, "runtime-canary", run, "home") ||
		home !== env.PI_SQUARE_HOME ||
		agentDir !== join(home, "agent") ||
		agentDir !== env.PI_SQUARE_CODING_AGENT_DIR ||
		env.PI_SQUARE_DESKTOP_USER_DATA_DIR !== join(home, "electron-user-data") ||
		workspace !== join(dirname(home), "workspace") ||
		env.PI_SQUARE_DEV_AUTO_APPROVE_ACTIONS !== "0"
	)
		throw new Error("Unbound Canary model profile");
	const expected = canaryModels(home, providerBaseUrl);
	if (!isDeepStrictEqual(readProfileFile(join(agentDir, "models.json")), expected))
		throw new Error("Changed Canary model configuration");
	return {
		home,
		providerBaseUrl,
		generation: state.desktopGeneration,
		ref: expected.providers[RUNTIME_CANARY_MODEL_PROVIDER].credentialRef,
	};
}

export async function prepareCanaryModel(
	packaged: boolean,
	temp: string,
	env: NodeJS.ProcessEnv,
	store: Pick<ModelCredentialStore, "isAvailable" | "has" | "set">,
	confirm: (home: string, endpoint: string) => Promise<boolean>,
) {
	if (!isCanaryProfile(packaged, env)) throw new Error("Expected Fresh Canary profile");
	const grant = binding(temp, env);
	if (!store.isAvailable()) throw new Error("Canary secure storage unavailable");
	if (grant.generation !== 1) {
		if (!store.has(grant.ref)) throw new Error("Missing Canary model credential");
		return true;
	}
	if (store.has(grant.ref)) throw new Error("Previous Canary credential");
	if (!(await confirm(grant.home, grant.providerBaseUrl))) return false;
	if (!isCanaryProfile(packaged, env) || !isDeepStrictEqual(binding(temp, env), grant) || store.has(grant.ref))
		throw new Error("Stale Canary model consent");
	store.set(grant.ref, `synthetic-${randomUUID()}`);
	return true;
}
