import type { TeamSessionDocument } from "@pi-square/agent-team";
import type {
	ConversationOwnershipCatalogPort,
	ConversationOwnershipRecord,
} from "../conversations/conversation-ownership-catalog.js";

/** 缺少工作区身份时不能根据 Team id 或路径推导归属。 */
export function requireTeamWorkspaceIdentity({ workspaceId, workspaceKind }: TeamSessionDocument) {
	if (!workspaceId?.trim() || (workspaceKind !== "project" && workspaceKind !== "session")) {
		throw new Error("Unbound Team workspace");
	}
	return { workspaceId, workspaceKind } as const;
}

export function agentTeamConversationOwnershipRecords(
	session: TeamSessionDocument,
): readonly ConversationOwnershipRecord[] {
	const common = {
		title: session.title ?? "",
		createdAt: session.createdAt,
		updatedAt: session.updatedAt,
		...requireTeamWorkspaceIdentity(session),
		cwd: session.cwd,
	};
	return [
		...(session.coordinationRuntime
			? [
					{
						...common,
						sessionPath: session.coordinationRuntime.sessionPath,
						owner: {
							kind: "agent-team" as const,
							teamId: session.teamId,
							teamSessionId: session.id,
							role: "coordination" as const,
						},
					},
				]
			: []),
		...Object.values(session.memberRuntime).map((runtime) => ({
			...common,
			sessionPath: runtime.sessionPath,
			owner: {
				kind: "agent-team" as const,
				teamId: session.teamId,
				teamSessionId: session.id,
				role: "member" as const,
			},
		})),
	];
}

export function registerAgentTeamSessionOwnership(
	session: TeamSessionDocument,
	catalog: ConversationOwnershipCatalogPort,
): Promise<void> {
	return catalog.register(agentTeamConversationOwnershipRecords(session));
}
