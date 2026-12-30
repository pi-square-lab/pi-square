import type { GoogleGenAI, GoogleGenAIOptions } from "@google/genai";
import type { ModelCallRequest } from "../../runtime/language-model-adapter.js";
import { resolveProviderMaxRetries } from "../retry-policy.js";
import type { GoogleVertexOptions } from "./options.js";

const API_VERSION = "v1";

export async function createGoogleVertexClient(
	request: ModelCallRequest<"google-vertex", GoogleVertexOptions>,
): Promise<GoogleGenAI> {
	const { model, options } = request;
	const headers = model.headers || options?.headers ? { ...model.headers, ...options?.headers } : undefined;
	// Retry outside the SDK so its final response parser can preserve error details.
	resolveProviderMaxRetries(options?.maxRetries);
	const config: GoogleGenAIOptions = {
		vertexai: true,
		project: resolveProject(options),
		location: resolveLocation(options),
		apiVersion: API_VERSION,
		httpOptions: {
			...(options?.fetch ? { fetch: options.fetch } : {}),
			...(headers ? { headers } : {}),
		},
	};
	const signal = options?.signal;
	const { GoogleGenAI } = await import("@google/genai");
	signal?.throwIfAborted();
	return new GoogleGenAI(config);
}

function resolveProject(options?: GoogleVertexOptions): string {
	const project = options?.project || process.env.GOOGLE_CLOUD_PROJECT || process.env.GCLOUD_PROJECT;
	if (!project) {
		throw new Error(
			"Vertex AI requires a project ID. Set GOOGLE_CLOUD_PROJECT/GCLOUD_PROJECT or pass project in options.",
		);
	}
	return project;
}

function resolveLocation(options?: GoogleVertexOptions): string {
	const location = options?.location || process.env.GOOGLE_CLOUD_LOCATION;
	if (!location) {
		throw new Error("Vertex AI requires a location. Set GOOGLE_CLOUD_LOCATION or pass location in options.");
	}
	return location;
}
