import type { UserMessage } from "@pi-square/ai";
import type { ContinuationPolicyContext } from "@pi-square/runtime-core/kernel";

export interface CodingAgentContinuationSource {
	collect(context: ContinuationPolicyContext): Promise<readonly UserMessage[]>;
}
