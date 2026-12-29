import type { TeamConversationBindingRecord, TeamSessionDocument, TeamSessionStateRecord } from "@pi-square/agent-team";
import type { ConversationDocument, RuntimeHost } from "@pi-square/runtime-core";
import type { ConversationOwnershipCatalogPort } from "../conversations/conversation-ownership-catalog.js";
import { TeamOperationQueue } from "./team-operation-queue.js";
import { registerAgentTeamSessionOwnership } from "./team-session-ownership.js";

export interface TeamSessionStateRepositoryOptions {
	readonly runtime: () => RuntimeHost;
	readonly ownershipCatalog?: ConversationOwnershipCatalogPort;
}

/** Sole owner of loaded Team Session state, coordination paths, persistence, and per-session transactions. */
export class TeamSessionStateRepository {
	private readonly sessions = new Map<string, TeamSessionDocument>();
	private readonly coordinationPaths = new Map<string, string>();
	private readonly transactions = new TeamOperationQueue();

	constructor(private readonly options: TeamSessionStateRepositoryOptions) {}

	get(sessionId: string): TeamSessionDocument | undefined {
		return this.sessions.get(sessionId);
	}

	set(session: TeamSessionDocument): void {
		this.sessions.set(session.id, session);
	}

	remove(sessionId: string): void {
		this.sessions.delete(sessionId);
		this.coordinationPaths.delete(sessionId);
	}

	values(): readonly TeamSessionDocument[] {
		return [...this.sessions.values()];
	}

	rememberCoordinationPath(sessionId: string, sessionPath: string): void {
		this.coordinationPaths.set(sessionId, sessionPath);
	}

	coordinationPath(sessionId: string): string | undefined {
		return this.coordinationPaths.get(sessionId);
	}

	async persist(session: TeamSessionDocument): Promise<void> {
		const coordination = session.coordinationRuntime;
		if (!coordination) throw new Error("Team coordination conversation is unavailable");
		const record: TeamSessionStateRecord = { customType: "agent-team.session-state.v1", session };
		const document = this.options.runtime().readSessionDocument(coordination.sessionId);
		const latest = latestMetadata(document, record.customType);
		if (
			!latest ||
			!isTeamSessionStateRecord(latest.data) ||
			JSON.stringify(latest.data.session) !== JSON.stringify(session)
		) {
			await this.options.runtime().appendSessionMetadataEntry(coordination.sessionId, record.customType, record);
		}
		await this.registerOwnership(session);
		this.set(session);
	}

	registerOwnership(session: TeamSessionDocument): Promise<void> {
		if (!this.options.ownershipCatalog) return Promise.resolve();
		return registerAgentTeamSessionOwnership(session, this.options.ownershipCatalog);
	}

	coordinate<T>(
		sessionId: string,
		load: () => Promise<TeamSessionDocument>,
		operation: (session: TeamSessionDocument) => Promise<T>,
	): Promise<T> {
		return this.transactions.run(sessionId, async () => operation(await load()));
	}

	coordinateLoaded<T>(sessionId: string, operation: (session: TeamSessionDocument) => Promise<T>): Promise<T> {
		return this.transactions.run(sessionId, async () => {
			const session = this.get(sessionId);
			if (!session) throw new Error(`Team session is not loaded: ${sessionId}`);
			return operation(session);
		});
	}
}

function latestMetadata(document: ConversationDocument, customType: string) {
	for (let index = document.entries.length - 1; index >= 0; index -= 1) {
		const entry = document.entries[index];
		if (entry?.type === "custom" && entry.customType === customType) return entry;
	}
}

function isTeamSessionStateRecord(value: unknown): value is TeamSessionStateRecord {
	return (
		typeof value === "object" &&
		value !== null &&
		"customType" in value &&
		value.customType === "agent-team.session-state.v1" &&
		"session" in value
	);
}

/** 角色或成员变更时记录一次绑定，重开同一修订不能重复追加。 */
export async function ensureTeamConversationBinding(
	session: TeamSessionDocument,
	runtime: Pick<RuntimeHost, "readSessionDocument" | "appendSessionMetadataEntry">,
): Promise<void> {
	const coordination = session.coordinationRuntime;
	if (!coordination) throw new Error("Team coordination conversation is unavailable");
	const binding: TeamConversationBindingRecord = {
		customType: "agent-team.binding.v1",
		teamId: session.teamId,
		teamRevision: session.teamRevision ?? 0,
		coordinationConversationId: coordination.sessionId,
		participants: Object.entries(session.memberRuntime)
			.map(([participantId, runtime]) => ({
				participantId,
				conversationId: runtime.sessionId,
				role: participantId === session.leaderMemberId ? ("leader" as const) : ("member" as const),
			}))
			.sort((left, right) => left.participantId.localeCompare(right.participantId)),
	};

	const document = runtime.readSessionDocument(coordination.sessionId);
	const latest = latestMetadata(document, binding.customType);
	if (latest && JSON.stringify(latest.data) === JSON.stringify(binding)) return;
	await runtime.appendSessionMetadataEntry(coordination.sessionId, binding.customType, binding);
}
