import { isDeepStrictEqual } from "node:util";
import { type Api, type Model, resolveEndpointBaseUrl } from "@pi-square/ai";
import { isProjectTextApi, projectRequestHeaders } from "@pi-square/cli-host/durable/text-binding";
import type { ModelsConfig } from "../models/model-settings-service.js";

/** 明确选择失效时不改投其他服务；没有偏好时只允许唯一候选，仍须用户确认。 */
export function sessionModelKey(config: ModelsConfig, requested?: string) {
	if (requested !== undefined) return requested;
	if (config.defaultModel) return config.defaultModel;
	let only: string | undefined;
	for (const [name, provider] of Object.entries(config.providers)) {
		for (const { id } of provider.models ?? []) {
			if (typeof resolveLocalModel(config.providers, name, id, true) === "string") continue;
			if (only) return;
			only = `${name}/${id}`;
		}
	}
	return only;
}

export function resolveLocalModel(
	providers: ModelsConfig["providers"],
	name: string,
	id: string,
	interactive: boolean,
) {
	if (!Object.hasOwn(providers, name)) return "model-unavailable" as const;
	const provider = providers[name];
	const definitions = provider.models?.filter((m) => m.id === id);
	if (provider.disabled || definitions?.length !== 1) return "model-unavailable" as const;
	const definition = definitions[0];
	const api = definition.api ?? provider.api;
	if (!provider.credentialRef || provider.apiKey) return "missing-credential" as const;
	if (!isProjectTextApi(api) || definition.imageGeneration) return "unsupported-model" as const;
	if (definition.modelId && definition.modelId !== id) return "model-mismatch" as const;
	if (provider.transportPreference === "prefer-websocket") return "unsupported-transport" as const;
	if (provider.authHeader) return "invalid-headers" as const;
	let headers: Record<string, string> | undefined;
	try {
		headers = projectRequestHeaders(provider.headers);
	} catch {
		return "invalid-headers" as const;
	}
	if (headers && !interactive) return "invalid-headers" as const;
	if (!provider.baseUrl) return "invalid-endpoint" as const;
	const baseUrl = resolveEndpointBaseUrl(api, provider.baseUrl, provider.autoVersionPath);
	const endpoint = URL.parse(baseUrl);
	if (
		!endpoint ||
		endpoint.username ||
		endpoint.password ||
		endpoint.hash ||
		endpoint.search ||
		!(endpoint.protocol === "https:" || (endpoint.protocol === "http:" && endpoint.hostname === "127.0.0.1"))
	)
		return "invalid-endpoint" as const;
	return {
		name,
		id,
		baseUrl,
		api,
		headers,
		compat: "compat" in provider ? provider.compat : undefined,
		modelOverrides: provider.modelOverrides,
		definition,
		credentialRef: provider.credentialRef,
		useProxy: provider.useProxy,
	};
}

/** 模型注册表可能叠加模型级请求头。只允许与已核准服务配置完全一致的快照，且不把原值放入模型目录。 */
export function sessionCatalogModel(model: Model<Api>, expected: Record<string, string> | undefined) {
	try {
		if (!isDeepStrictEqual(projectRequestHeaders(model.headers), expected)) return;
	} catch {
		// 覆盖项不合法时拒绝该候选，禁止将原始值传入错误提示。
		return;
	}
	const { headers: _headers, ...catalog } = model;
	return catalog;
}
