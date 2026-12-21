import { streamSimpleOpenAIResponses } from "@tengen/ai";
import { hostModelHandlers, readDurableHostInput, serveDurableHost } from "@tengen/runtime-node/durable";
import { createModelNetwork } from "@tengen/runtime-node/host";
import { z } from "zod";
import { managedScope } from "./managed-scope.js";

const inputSchema = z.strictObject({
	provider: z.string().min(1),
	modelId: z.string().min(1),
	baseUrl: z.string().refine((value) => {
		const url = URL.parse(value);
		return (
			!!url &&
			!url.username &&
			!url.password &&
			!url.search &&
			!url.hash &&
			(url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "127.0.0.1"))
		);
	}),
	apiKey: z
		.string()
		.trim()
		.min(1)
		.refine((value) => !/^\*+$/.test(value)),
	headers: z.record(z.string(), z.string()).optional(),
	useProxy: z.boolean().optional(),
	proxy: z
		.strictObject({
			enabled: z.boolean(),
			protocol: z.enum(["http", "https"]),
			host: z.string(),
			port: z.number().int(),
			username: z.string().optional(),
			password: z.string().optional(),
		})
		.optional(),
	env: z.strictObject({
		http_proxy: z.string().optional(),
		https_proxy: z.string().optional(),
		no_proxy: z.string().optional(),
	}),
});

async function hostBinding() {
	const bytes = await readDurableHostInput();
	try {
		return inputSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
	} catch {
		// JSON/Zod 的错误可含输入片段，不能沿启动错误返回。
		throw new Error("Invalid managed model binding");
	} finally {
		bytes.fill(0);
	}
}

/** 单轮文本预检的预算归整个 Host，而非某次可重建的 Worker 绑定。 */
export async function run() {
	const { scope, model } = managedScope("host");
	const input = await hostBinding();
	if (input.provider !== model.provider || input.modelId !== model.id)
		throw new Error("Managed model identity mismatch");
	const network = createModelNetwork({ proxy: input.proxy, env: input.env, useProxy: () => input.useProxy });
	const transport = network.fetchFor(model.provider);
	const bound = { ...model, api: "openai-responses" as const, baseUrl: input.baseUrl, headers: input.headers };
	let issued = false;
	serveDurableHost(scope, {
		attach(_epoch, control, worker) {
			const handlers = hostModelHandlers(worker, {
				model: bound,
				authorized: () => !control.signal.aborted,
				revoked: control.signal,
				resolveCredential: async () => input.apiKey,
				stream(_model, context, options) {
					const user = context.messages[0];
					if (
						issued ||
						context.systemPrompt ||
						context.tools?.length ||
						context.messages.length !== 1 ||
						user?.role !== "user" ||
						(typeof user.content === "string"
							? user.content !== "Reply with OK only."
							: user.content.length !== 1 ||
								user.content[0]?.type !== "text" ||
								user.content[0].text !== "Reply with OK only.")
					)
						throw new Error("Managed model request refused");
					issued = true;
					return streamSimpleOpenAIResponses(bound, context, {
						...options,
						maxTokens: 64,
						cacheRetention: "none",
						maxRetries: 0,
						fetch: (target, init) => transport(target, { ...init, redirect: "error" }),
					});
				},
			});
			return { handlers, close: () => undefined };
		},
		dispose: () => network.dispose(),
	});
}
