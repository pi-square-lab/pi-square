import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { conversationOwnershipCatalog } from "./conversation-ownership-catalog.js";
import { assertOrdinaryConversationPath } from "./conversation-ownership-guard.js";

const home = await vi.hoisted(async () => {
	const { mkdtemp } = await import("node:fs/promises");
	const { join } = await import("node:path");
	const home = await mkdtemp(join(import.meta.dirname, ".ownership-"));
	vi.stubEnv("PI_SQUARE_HOME", home);
	return home;
});

afterAll(async () => {
	vi.unstubAllEnvs();
	await rm(home, { recursive: true, force: true });
});

describe("assertOrdinaryConversationPath", () => {
	it("只按当前归属目录判定，登记 Team 后立即拒绝，撤销登记后恢复", async () => {
		const path = join(home, "sessions", `${"a".repeat(64)}.pi`, "session.sqlite");
		await expect(assertOrdinaryConversationPath(path)).resolves.toBe(path);
		await conversationOwnershipCatalog.register([
			{
				sessionPath: path,
				owner: { kind: "agent-team", teamId: "team", teamSessionId: "session", role: "member" },
				title: "member",
				createdAt: 1,
				updatedAt: 2,
			},
		]);
		await expect(assertOrdinaryConversationPath(path)).rejects.toThrow(
			"Conversation is managed by Agent Team: team/session",
		);
		await conversationOwnershipCatalog.removeByTeamSession("team", "session");
		await expect(assertOrdinaryConversationPath(path)).resolves.toBe(path);
	});

	it("查询异常不能当作无归属", async () => {
		const path = join(home, "sessions", `${"b".repeat(64)}.pi`, "session.sqlite");
		const getOwner = vi.fn(async () => {
			throw new Error("catalog unavailable");
		});
		await expect(assertOrdinaryConversationPath(path, { getOwner })).rejects.toThrow("catalog unavailable");
		expect(getOwner).toHaveBeenCalledWith(path);
	});
});
