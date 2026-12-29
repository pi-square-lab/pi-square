import { describe, expect, it, onTestFinished } from "vitest";
import {
	type CodingAgentSdkSessionFactoryOptions,
	createCodingAgentSdkSession as createSdkSession,
} from "../../src/host/sdk-session/runtime-factory.js";
import { managedSdk } from "../fixtures/managed-sdk.js";

describe("Coding Agent SDK session integration", () => {
	it("moves Session resources with the active identity and disposes each exactly once", async () => {
		const initialized: string[] = [];
		const disposed: string[] = [];
		const { session } = await createCodingAgentSdkSession({
			sessionId: "sdk-resource-initial",
			session: { includeAgentSkills: false },
			initializeSession: async ({ session: runtimeSession, source }) => {
				initialized.push(`${source}:${runtimeSession.sessionId}`);
				return {
					id: `resource:${runtimeSession.sessionId}`,
					dispose: () => {
						disposed.push(runtimeSession.sessionId);
					},
				};
			},
		});

		await session.newSession();
		const activeSessionId = session.sessionId;
		expect(initialized).toEqual(["initial:sdk-resource-initial", `transition:${activeSessionId}`]);
		expect(disposed).toEqual(["sdk-resource-initial"]);

		await session.close();
		expect(disposed).toEqual(["sdk-resource-initial", activeSessionId]);
	});

	it("rolls back the SDK identity and target resource when transition finalization fails", async () => {
		const disposed: string[] = [];
		const { session } = await createCodingAgentSdkSession({
			sessionId: "sdk-resource-source",
			session: { includeAgentSkills: false },
			initializeSession: async ({ session: runtimeSession }) => ({
				id: `resource:${runtimeSession.sessionId}`,
				dispose: () => {
					disposed.push(runtimeSession.sessionId);
				},
			}),
			transitionLifecycle: {
				after: async () => {
					throw new Error("SDK binding finalization failed");
				},
			},
		});

		await expect(session.newSession()).rejects.toThrow("SDK binding finalization failed");

		expect(session.sessionId).toBe("sdk-resource-source");
		expect(disposed).toHaveLength(1);
		expect(disposed[0]).not.toBe("sdk-resource-source");
		await expect(session.prompt("source remains usable")).resolves.toBeUndefined();
	});

	it("rolls back the composition when SDK session initialization fails", async () => {
		await expect(
			createCodingAgentSdkSession({
				sessionId: "sdk-rollback",
				composition: {
					resolveSystemPromptOptions: () => {
						throw new Error("system prompt initialization failed");
					},
				},
				session: { includeAgentSkills: false },
			}),
		).rejects.toThrow("system prompt initialization failed");

		const recovered = await createCodingAgentSdkSession({
			sessionId: "sdk-recovered",
		});
		expect(recovered.session.sessionId).toBe("sdk-recovered");
	});

	it("owns feature resources before and after the Runtime Session lifecycle", async () => {
		const disposed: string[] = [];
		const { session } = await createCodingAgentSdkSession({
			sessionId: "sdk-owned-resources",
			session: { includeAgentSkills: false },
			ownedResources: [
				{
					id: "host-resource",
					dispose: () => {
						disposed.push("host");
					},
				},
			],
			initializeSession: async () => ({
				id: "session-resource",
				dispose: () => {
					disposed.push("session");
				},
			}),
		});

		await session.close();

		expect(disposed).toEqual(["session", "host"]);
	});
});

async function createCodingAgentSdkSession(
	input: Pick<
		CodingAgentSdkSessionFactoryOptions,
		"ownedResources" | "session" | "initializeSession" | "transitionLifecycle"
	> & {
		sessionId: string;
		composition?: Partial<CodingAgentSdkSessionFactoryOptions["composition"]>;
	},
) {
	const { options, directory, root, grants } = await managedSdk();
	const { product, composition } = options();
	const { sessionId, ...bindings } = input;
	grants.add(sessionId);
	const result = await createSdkSession(
		{
			...bindings,
			storage: { kind: "file-create", conversationDir: root, sessionId },
			composition: { ...composition, ...input.composition },
			identityRuntime: {
				...directory,
				createSessionCatalog: () => directory.catalog,
				resolveStorage: () => ({
					operation: "create",
					sessionId,
					conversationDir: root,
					createConversationPersistence: product.createConversationPersistence,
				}),
			},
		},
		product.createBackend,
	);
	onTestFinished(() => result.session.close());
	return result;
}
