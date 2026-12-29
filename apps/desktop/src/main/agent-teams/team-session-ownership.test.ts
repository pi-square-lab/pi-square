import type { TeamSessionDocument } from "@pi-square/agent-team";
import { describe, expect, it } from "vitest";
import type {
	ConversationOwnershipCatalogPort,
	ConversationOwnershipRecord,
} from "../conversations/conversation-ownership-catalog.js";
import { agentTeamConversationOwnershipRecords, registerAgentTeamSessionOwnership } from "./team-session-ownership.js";

function teamSession(): TeamSessionDocument {
	return {
		schemaVersion: 1,
		revision: 0,
		id: "team-session",
		teamId: "team",
		name: "Team session",
		cwd: "C:/workspace",
		workspaceKind: "project",
		workspaceId: "C:/workspace",
		leaderMemberId: "leader",
		activeMemberIds: ["leader"],
		memberHandles: { leader: "leader" },
		createdAt: 1,
		updatedAt: 2,
		coordinationRuntime: { sessionId: "coordination", sessionPath: "C:/sessions/coordination.pi/session.sqlite" },
		events: [],
		memberRuntime: {
			leader: {
				sessionId: "member",
				sessionPath: "C:/sessions/member.pi/session.sqlite",
				agentProfileRevision: 1,
				deliveredEventIds: [],
			},
		},
	};
}

function catalog(register: ConversationOwnershipCatalogPort["register"]): ConversationOwnershipCatalogPort {
	return {
		register,
		listByTeam: async () => [],
		getOwner: async () => undefined,
		filterUserSessions: async (sessions) => [...sessions],
	};
}

describe("Team ownership", () => {
	it("拒绝给缺失或已退役的工作区补造所有权", () => {
		for (const workspace of [
			{ workspaceId: undefined },
			{ workspaceKind: undefined },
			{ workspaceKind: "team-default" as const },
		]) {
			expect(() => agentTeamConversationOwnershipRecords({ ...teamSession(), ...workspace })).toThrow(
				"Unbound Team workspace",
			);
		}
	});

	it("projects generated session titles without falling back to the Team name", () => {
		const session = teamSession();
		expect(agentTeamConversationOwnershipRecords(session)[0]).toMatchObject({
			title: "",
		});
		expect(agentTeamConversationOwnershipRecords({ ...session, title: "Review deployment plan" })[0]).toMatchObject({
			title: "Review deployment plan",
		});
	});
	it("按本次受管会话同时登记协调和成员路径", async () => {
		const batches: (readonly ConversationOwnershipRecord[])[] = [];
		const ownership = catalog(async (records) => {
			batches.push(records);
		});
		await registerAgentTeamSessionOwnership(teamSession(), ownership);
		expect(batches).toHaveLength(1);
		expect(batches[0].map((record) => [record.owner.role, record.sessionPath])).toEqual([
			["coordination", "C:/sessions/coordination.pi/session.sqlite"],
			["member", "C:/sessions/member.pi/session.sqlite"],
		]);
	});

	it("登记失败不能宣称成功或缓存旧拒绝结果", async () => {
		let available = false;
		const registered: ConversationOwnershipRecord[] = [];
		const owner = catalog(async (records) => {
			if (!available) throw new Error("write failed");
			registered.push(...records);
		});
		const session = teamSession();
		await expect(registerAgentTeamSessionOwnership(session, owner)).rejects.toThrow("write failed");
		expect(registered).toEqual([]);
		available = true;
		await registerAgentTeamSessionOwnership(session, owner);
		expect(registered.map(({ owner }) => owner)).toEqual([
			{ kind: "agent-team", teamId: "team", teamSessionId: "team-session", role: "coordination" },
			{ kind: "agent-team", teamId: "team", teamSessionId: "team-session", role: "member" },
		]);
	});
});
