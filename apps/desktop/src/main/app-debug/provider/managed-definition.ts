import { isDeepStrictEqual } from "node:util";
import { type ProxyConfig, resolveEndpointBaseUrl } from "@pi-square/ai";
import { z } from "zod";
import type { ApplicationCacheNamespace } from "../../cache/application-cache-service.js";
import type { ProviderConfig } from "../../models/model-settings-service.js";
import { type DebugDefinition, DebugError } from "../types.js";
import { runManagedProbe } from "./managed.js";
import { waitForSignal } from "./wait-for-signal.js";

const request = z.strictObject({
	modelKey: z
		.string()
		.max(256)
		.regex(/^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*$/),
});
export function isManagedDebugProfile(packaged: boolean, env: NodeJS.ProcessEnv) {
	return (
		!packaged &&
		env.PI_SQUARE_UI_VERIFICATION === "1" &&
		/^\.pi-square-ui-debug-[a-f0-9]+$/.test(env.PI_SQUARE_CONFIG_DIR ?? "")
	);
}
interface Dependencies {
	cache: ApplicationCacheNamespace;
	provider(id: string): ProviderConfig | undefined;
	credential(ref: string): string | undefined;
	proxy(): Promise<ProxyConfig | undefined>;
	watch(listener: () => void): () => void;
}

/** 本地保险库是唯一凭据来源。既不查询远程模型目录，也不回退到通用环境密钥。 */
export function managedInput(
	modelKey: string,
	dependencies: Pick<Dependencies, "provider" | "credential">,
	proxy: ProxyConfig | undefined,
	env: NodeJS.ProcessEnv,
) {
	return Buffer.from(JSON.stringify(resolveManagedInput(modelKey, dependencies, proxy, env)));
}
function resolveManagedInput(
	modelKey: string,
	dependencies: Pick<Dependencies, "provider" | "credential">,
	proxy: ProxyConfig | undefined,
	env: NodeJS.ProcessEnv,
) {
	const [provider, modelId] = modelKey.split("/");
	const config = dependencies.provider(provider);
	const matches = config?.models?.filter((m) => m.id === modelId);
	if (
		!config ||
		config.disabled ||
		config.api === "openai-codex-responses" ||
		!config.baseUrl ||
		matches?.length !== 1 ||
		(matches[0].input !== undefined && !matches[0].input.includes("text")) ||
		(matches[0].api ?? config.api) !== "openai-responses" ||
		(matches[0].modelId && matches[0].modelId !== modelId)
	)
		throw new DebugError("DEBUG_PROVIDER_MODEL_NOT_FOUND", "Expected one enabled local Responses model.");
	const baseUrl = resolveEndpointBaseUrl("openai-responses", config.baseUrl, config.autoVersionPath);
	const url = URL.parse(baseUrl);
	if (
		!url ||
		url.protocol !== "https:" ||
		url.username ||
		url.password ||
		url.search ||
		url.hash ||
		config.transportPreference === "prefer-websocket"
	)
		throw new DebugError("DEBUG_PROVIDER_UNSUPPORTED_ENDPOINT", "Expected an HTTPS Responses endpoint with SSE.");
	const headers = config.headers;
	if (headers && Object.keys(headers).some((name) => /^(authorization|proxy-authorization|cookie|host)$/i.test(name)))
		throw new DebugError("DEBUG_PROVIDER_UNSUPPORTED_HEADERS", "Conflicting request headers.");
	const apiKey = config.credentialRef && dependencies.credential(config.credentialRef)?.trim();
	if (!apiKey || /^\*+$/.test(apiKey))
		throw new DebugError("DEBUG_PROVIDER_CREDENTIAL_MISSING", "Missing local provider credential.");
	return {
		provider,
		modelId,
		baseUrl,
		apiKey,
		headers,
		useProxy: config.useProxy,
		// 供应商明确排除代理时不传代理口令，也不继承环境代理。
		proxy: proxy?.enabled && config.useProxy !== false ? proxy : undefined,
		env: proxy?.enabled
			? {}
			: {
					http_proxy: env.http_proxy ?? env.HTTP_PROXY,
					https_proxy: env.https_proxy ?? env.HTTPS_PROXY,
					no_proxy: env.no_proxy ?? env.NO_PROXY,
				},
	};
}

export function createManagedDefinition(dependencies: Dependencies, multi = false): DebugDefinition {
	let active = false;
	return {
		id: multi ? "provider.durableMulti" : "provider.durable",
		category: "provider",
		title: multi ? "Verify two isolated Desktop model turns" : "Verify one managed model turn",
		summary: multi
			? "Two synthetic requests to DS/deepseek-flash across a complete Desktop runtime restart."
			: "Send one synthetic text request from the isolated Host and reopen the same conversation after Worker restart.",
		inputSchema: {
			description: "An enabled local Responses modelKey. Requires an explicit paid-call authorization.",
		},
		examples: [],
		validateInput(input) {
			const parsed = request.safeParse(input);
			if (!parsed.success || (multi && parsed.data.modelKey !== "DS/deepseek-flash"))
				throw new DebugError("DEBUG_INVALID_INPUT", "Expected an authorized provider/model key.");
			return parsed.data;
		},
		async run(input, context) {
			const { modelKey } = request.parse(input);
			if (multi && modelKey !== "DS/deepseek-flash")
				throw new DebugError("DEBUG_INVALID_INPUT", "Expected the authorized verification model.");
			if (active) throw new DebugError("DEBUG_MANAGED_BUSY", "A verification is already running.");
			const revoked = new AbortController();
			const signal = AbortSignal.any([
				revoked.signal,
				AbortSignal.timeout(90000),
				...(context.signal ? [context.signal] : []),
			]);
			// 修改时的通知可能只列出剩余服务商，整体失效才能覆盖删除当前服务商。
			const off = dependencies.watch(() => revoked.abort());
			active = true;
			try {
				signal.throwIfAborted();
				const proxy = await waitForSignal(dependencies.proxy(), signal);
				if (multi) {
					const { runManagedConversation } = await import("./managed-conversation.js");
					const { baseUrl, useProxy, headers } = resolveManagedInput(modelKey, dependencies, proxy, process.env);
					return await runManagedConversation({
						cache: dependencies.cache,
						signal,
						desktopRoot: process.cwd(),
						headers,
						baseUrl,
						useProxy,
						proxy,
						resolveCredential: async () => {
							signal.throwIfAborted();
							const current = resolveManagedInput(modelKey, dependencies, proxy, process.env);
							if (
								current.baseUrl !== baseUrl ||
								current.useProxy !== useProxy ||
								!isDeepStrictEqual(headers, current.headers)
							)
								throw new DebugError("DEBUG_MANAGED_ABORTED", "Verification binding changed.");
							return current.apiKey;
						},
					});
				}
				let validation: DebugError | undefined;
				try {
					return await runManagedProbe({
						cache: dependencies.cache,
						modelKey,
						signal,
						hostInput: async () => {
							try {
								return managedInput(modelKey, dependencies, proxy, process.env);
							} catch (error) {
								if (error instanceof DebugError) validation = error;
								throw error;
							}
						},
					});
				} catch (error) {
					throw validation ?? error;
				}
			} catch (error) {
				if (error instanceof DebugError) throw error;
				if (signal.aborted) throw new DebugError("DEBUG_MANAGED_ABORTED", "Managed model verification aborted.");
				throw new DebugError("DEBUG_MANAGED_UNAVAILABLE", "Managed model verification unavailable.");
			} finally {
				active = false;
				off();
			}
		},
	};
}
