import {
	type ModelTransportPreference,
	supportsFineGrainedToolStreaming,
	supportsModelTransportPreference,
} from "@pi-square/ai";

export const RETIRED_CODEX_API = "openai-codex-responses";

/** 模型可以覆盖 API，但不能自行启用或继承其他协议的端点偏好。 */
export function endpointTransport(
	endpoint: {
		readonly api?: string;
		readonly transportPreference?: ModelTransportPreference;
		readonly fineGrainedToolStreaming?: boolean;
	},
	modelApi: string,
): { transportPreference?: ModelTransportPreference; fineGrainedToolStreaming?: boolean } {
	if (supportsFineGrainedToolStreaming(endpoint.api) && supportsFineGrainedToolStreaming(modelApi)) {
		return { fineGrainedToolStreaming: endpoint.fineGrainedToolStreaming ?? true };
	}
	return supportsModelTransportPreference(endpoint.api) && modelApi === endpoint.api && endpoint.transportPreference
		? { transportPreference: endpoint.transportPreference }
		: {};
}
