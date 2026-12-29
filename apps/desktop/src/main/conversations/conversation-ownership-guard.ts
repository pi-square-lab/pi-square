import { resolve } from "node:path";
import {
	type ConversationOwnershipCatalogPort,
	conversationOwnershipCatalog,
} from "./conversation-ownership-catalog.js";

export type ConversationOwnershipGuardDependencies = Pick<ConversationOwnershipCatalogPort, "getOwner">;

/** Protects ordinary-product commands from targeting a Conversation owned by another product. */
export async function assertOrdinaryConversationPath(
	sessionPath: string,
	dependencies: ConversationOwnershipGuardDependencies = conversationOwnershipCatalog,
): Promise<string> {
	const absolutePath = resolve(sessionPath);
	const owner = await dependencies.getOwner(absolutePath);
	if (owner) {
		throw new Error(`Conversation is managed by Agent Team: ${owner.teamId}/${owner.teamSessionId}`);
	}
	return absolutePath;
}
