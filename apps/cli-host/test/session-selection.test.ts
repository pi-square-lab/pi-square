import type { RuntimeSessionCatalog, SessionHistoryInfo } from "@pi-square/runtime-core";
import { describe, expect, it, vi } from "vitest";
import { resolveImSessionPath } from "../src/rpc/im-session-selection.js";

describe("IM session selection", () => {
	it("keeps explicit and fresh session selection independent from catalog order", async () => {
		const listSessions = vi.fn(async () => []);
		const sessionCatalog = createSessionCatalog(listSessions);

		await expect(
			resolveImSessionPath({
				explicitSessionPath: "C:/sessions/explicit/session.sqlite",
				continueSession: true,
				cwd: "C:/workspace",
				sessionDir: "C:/sessions",
				sessionCatalog,
			}),
		).resolves.toBe("C:/sessions/explicit/session.sqlite");
		await expect(
			resolveImSessionPath({
				continueSession: false,
				cwd: "C:/workspace",
				sessionDir: "C:/sessions",
				sessionCatalog,
			}),
		).resolves.toBeUndefined();
		expect(listSessions).not.toHaveBeenCalled();
	});

	it("selects the most recently modified authorized session", async () => {
		const sessions = [
			session("other", "C:/sessions/other/session.sqlite", 2),
			session("managed-old", "C:/sessions/old/session.sqlite", 1),
			session("managed-new", "C:/sessions/new/session.sqlite", 3),
		];
		const listSessions = vi.fn(async () => sessions);

		await expect(
			resolveImSessionPath({
				continueSession: true,
				cwd: "C:/workspace",
				sessionDir: "C:/sessions",
				sessionCatalog: createSessionCatalog(listSessions),
			}),
		).resolves.toBe("C:/sessions/new/session.sqlite");
		expect(listSessions).toHaveBeenCalledWith("C:/workspace", "C:/sessions");
	});

	it("returns no path when continue has no existing session", async () => {
		await expect(
			resolveImSessionPath({
				continueSession: true,
				cwd: "C:/workspace",
				sessionDir: "C:/sessions",
				sessionCatalog: createSessionCatalog(async () => []),
			}),
		).resolves.toBeUndefined();
	});
});

function session(id: string, path: string, modifiedAt: number): SessionHistoryInfo {
	return {
		id,
		path,
		cwd: "C:/workspace",
		firstMessage: id,
		modifiedAt,
	};
}

function createSessionCatalog(listSessions: RuntimeSessionCatalog["listSessions"]): RuntimeSessionCatalog {
	return {
		ownsSession: async () => false,
		listProjects: async () => [],
		listSessions,
		renameSession: async () => {},
		deleteSessionArtifacts: async () => {},
	};
}
