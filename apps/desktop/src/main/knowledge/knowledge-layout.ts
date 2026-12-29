import { join } from "node:path";
import { getPiSquareHomePath } from "@pi-square/action-rpc";

export function getKnowledgeRoot(): string {
	return join(getPiSquareHomePath(), "knowledges");
}
