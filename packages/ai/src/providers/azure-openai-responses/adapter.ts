import { getEnvApiKey } from "../../env-api-keys.js";
import { requireProviderCredential } from "../../provider-kit/index.js";
import { createResponsesAdapter } from "../openai-responses/adapter.js";
import { normalizeOpenAISdkError } from "../sdk-connection-errors.js";
import type { AzureOpenAIResponsesOptions } from "./options.js";
import {
	azureOpenAIResponsesClientOptions,
	buildAzureOpenAIResponsesParams,
	resolveDeploymentName,
} from "./request.js";

export const azureOpenAIResponsesAdapter = createResponsesAdapter<
	"azure-openai-responses",
	AzureOpenAIResponsesOptions
>(
	"azure-openai-responses",
	async ({ request, signal, beginRequest, start, consume }) => {
		const { model, context, options } = request;
		const apiKey = requireProviderCredential(
			model,
			options?.apiKey || getEnvApiKey(model.provider),
			"Azure OpenAI API key is required. Set AZURE_OPENAI_API_KEY environment variable or pass it as an argument.",
		);
		const clientOptions = azureOpenAIResponsesClientOptions(model, apiKey, options);
		const params = buildAzureOpenAIResponsesParams(model, context, options, resolveDeploymentName(model, options));
		const onPayload = options?.onPayload;
		const { AzureOpenAI } = await import("openai");
		signal?.throwIfAborted();
		const client = new AzureOpenAI(clientOptions);
		onPayload?.(params);
		beginRequest("sse");
		const providerStream = await client.responses.create(params, signal ? { signal } : undefined);
		start();
		await consume(providerStream);
	},
	normalizeOpenAISdkError,
);
