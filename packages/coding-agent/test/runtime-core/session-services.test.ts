import { RuntimeHost, type RuntimeSessionCatalog } from "@pi-square/runtime-core";
import { describe, expect, it, vi } from "vitest";
import {
	type CodingAgentSharedModelSource,
	createCodingAgentSharedModelController,
} from "../../src/public-api/host-services.js";

describe("runtime host process services", () => {
	it("delegates shared model auth refresh and background refresh", async () => {
		const setServerToken = vi.fn();
		const loadRemoteModels = vi.fn(async (): Promise<"unauthorized" | undefined> => undefined);
		const source: CodingAgentSharedModelSource = { setServerToken, loadRemoteModels };
		const controller = createCodingAgentSharedModelController(source);

		await controller.refreshAuth("token");
		controller.refreshInBackground();

		expect(setServerToken).toHaveBeenCalledWith("token");
		expect(loadRemoteModels).toHaveBeenCalledTimes(2);
	});

	it("delegates offline catalog without direct file history operations", async () => {
		const projects = [{ cwd: "C:/workspace", sessionCount: 2 }];
		const sessions = [
			{
				id: "session-1",
				path: "C:/sessions/one.pi",
				cwd: "C:/workspace",
				firstMessage: "hello",
				modifiedAt: 1,
			},
		];
		const listProjects = vi.fn(async () => projects);
		const listSessions = vi.fn(async () => sessions);
		const renameSession = vi.fn(async () => {});
		const deleteSessionArtifacts = vi.fn(async () => {});
		const sessionCatalog: RuntimeSessionCatalog = {
			ownsSession: vi.fn(async () => true),
			listProjects,
			listSessions,
			renameSession,
			deleteSessionArtifacts,
		};
		const host = new RuntimeHost({ sessionCatalog });

		expect(await host.listProjects()).toEqual(projects);
		expect(await host.listSessions("C:/workspace", "C:/sessions")).toEqual(sessions);
		expect(host).not.toHaveProperty("readSessionHistoryFromFile");
		await host.renameSession("C:/sessions/one.pi", "renamed");
		await host.deleteSession("C:/sessions/one.pi");

		expect(listSessions).toHaveBeenCalledWith("C:/workspace", "C:/sessions");
		expect(renameSession).toHaveBeenCalledWith("C:/sessions/one.pi", "renamed");
		expect(deleteSessionArtifacts).toHaveBeenCalledWith("C:/sessions/one.pi");
	});
});
