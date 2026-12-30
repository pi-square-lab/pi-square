import type { ThinkingLevel } from "@google/genai";
import type { ModelCallRequest } from "../../runtime/language-model-adapter.js";
import { buildGoogleGenerateContentParams } from "../google-stream/request.js";
import type { GoogleThinkingLevel } from "../google-stream/thinking.js";
import type { GoogleVertexOptions } from "./options.js";

const thinkingLevels = {
	THINKING_LEVEL_UNSPECIFIED: "THINKING_LEVEL_UNSPECIFIED",
	MINIMAL: "MINIMAL",
	LOW: "LOW",
	MEDIUM: "MEDIUM",
	HIGH: "HIGH",
} satisfies Record<GoogleThinkingLevel, `${ThinkingLevel}`>;

export function buildGoogleVertexParams(request: ModelCallRequest<"google-vertex", GoogleVertexOptions>) {
	return buildGoogleGenerateContentParams(
		request.model,
		request.context,
		request.options,
		(level) => thinkingLevels[level as GoogleThinkingLevel] as ThinkingLevel,
	);
}
