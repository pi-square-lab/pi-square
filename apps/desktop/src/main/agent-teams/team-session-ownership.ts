import type { TeamSessionDocument } from "@pi-square/agent-team";
import type {
	ConversationOwnershipCatalogPort,
	ConversationOwnershipRecord,
} from "../conversations/conversation-ownership-catalog.js";
export function agentTeamConversationOwnershipRecords(
	session: TeamSessionDocument,
): readonly ConversationOwnershipRecord[] {
	const common = {
		title: session.title ?? "",
		createdAt: session.createdAt,
		updatedAt: session.updatedAt,
		workspaceKind:
			session.workspaceKind ??
			(session.workspaceId && session.workspaceId !== `agent-team:${session.teamId}`
				? ("project" as const)
				: ("team-default" as const)),
		workspaceId: session.workspaceId ?? `agent-team:${session.teamId}`,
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
