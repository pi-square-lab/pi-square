import type { AgentMessage } from "@pi-square/agent-core";
import type { Api, Model } from "@pi-square/ai";

export interface MemoryFactExtractionInput {
	readonly currentEntries: readonly string[];
	readonly messages: readonly AgentMessage[];
	readonly model: Model<Api>;
	readonly apiKey: string;
	readonly signal: AbortSignal;
}

export interface MemoryFactExtractor {
	extract(input: MemoryFactExtractionInput): Promise<readonly string[]>;
}
