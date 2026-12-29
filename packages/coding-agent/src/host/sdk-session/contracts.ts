export const CODING_AGENT_SDK_HOST_ERROR_CODES = {
	NO_MODEL: "greenfield_sdk_no_model",
} as const;

export type CodingAgentSdkHostErrorCode =
	(typeof CODING_AGENT_SDK_HOST_ERROR_CODES)[keyof typeof CODING_AGENT_SDK_HOST_ERROR_CODES];

export class CodingAgentSdkHostError extends Error {
	constructor(
		readonly code: CodingAgentSdkHostErrorCode,
		message: string,
	) {
		super(message);
		this.name = "CodingAgentSdkHostError";
	}
}
