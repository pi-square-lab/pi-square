import type { EcosystemHookRuntime } from "@pi-square/ecosystem-adapter";
import {
	createRuntimeObservationPublisher,
	InMemoryRuntimeSessionMarkerIndex,
	InMemoryRuntimeSessionValueIndex,
	type RuntimeModel,
	type RuntimeObservationRecord,
	type RuntimeResourceContext,
} from "@pi-square/runtime-core";

import { SessionExtensionComposition } from "@pi-square/runtime-core/session-extensions";
import { describe, expect, it, vi } from "vitest";
import {
	type CodingAgentSessionResourceIndexes,
	createCodingAgentSessionResourceLifecycle,
} from "../../src/composition/session-lifecycle/resource-lifecycle.js";
import type { CodingToolsRuntimeComposition } from "../../src/composition/tool-surface/runtime-tools-composition.js";
import type { CodingAgentTurnCapabilitySessionAssembly } from "../../src/composition/turn/capability-session-assembly.js";
import { createCodingAgentBackgroundWorkSessionExtension } from "../../src/execution/background/background-work-session-extension.js";
import type { CodingAgentSessionExecutionRuntime } from "../../src/execution/session/runtime.js";
import type { CodingAgentExtensionRunBridge } from "../../src/extensions/runtime/extension-run-bridge.js";
import type { CodingAgentAskUserQuestionExtensionRuntime } from "../../src/features/ask-user-question/ask-user-question-session-extension.js";
import type { CodingAgentTodoRuntime } from "../../src/features/todo/contracts.js";
import { CodingAgentToolDisclosureRuntime } from "../../src/features/tool-disclosure/index.js";
import type { CodingAgentSessionConfigurationState } from "../../src/host/session-configuration/configuration-state.js";
import type { CodingAgentMemoryController, CodingAgentMemoryRolloverRuntime } from "../../src/memory/index.js";
import type { CodingAgentPluginMcpRuntime } from "../../src/plugins/runtime/mcp-runtime.js";
import type { CodingAgentPluginConfigurationRuntime } from "../../src/plugins/runtime/plugin-configuration-runtime.js";
import { createCodingAgentPluginConfigurationSessionExtension } from "../../src/plugins/runtime/plugin-configuration-session-extension.js";
import type {
	CodingAgentContextRuntime,
	CodingAgentRuntimeToolRegistration,
} from "../../src/runtime-contracts/index.js";
import { CODING_AGENT_LIFECYCLE_ISSUE_OBSERVATION } from "../../src/runtime-contracts/lifecycle-observability.js";
import type { CodingAgentConversationContextOverlay } from "../../src/sessions/projection/conversation-context-overlay.js";

describe("Coding Agent Session Resource Lifecycle", () => {
	it("keeps resources on the owning session and retries only failed cleanup phases", async () => {
		const activeSessionId = "source";
		let turnDisposals = 0;
		let executionDisposals = 0;
		let pluginDisposals = 0;
		let todoDisposals = 0;
		let contextDisposals = 0;
		const events: string[] = [];
		const observations: RuntimeObservationRecord[] = [];
		const observationPublisher = createRuntimeObservationPublisher({
			port: {
				record(observation) {
					observations.push(observation);
				},
			},
		});
		const indexes = createIndexes();
		const pluginMcpRuntime = {
			async dispose() {
				pluginDisposals += 1;
				if (pluginDisposals === 1) throw new Error("transient release failure");
			},
		} as unknown as CodingAgentPluginMcpRuntime;
		const executionRuntime = {
			async dispose() {
				executionDisposals += 1;
			},
		} as unknown as CodingAgentSessionExecutionRuntime;
		const configurationState = {} as CodingAgentSessionConfigurationState;
		const resourceContext = {} as RuntimeResourceContext;
		const extensionEvents = {} as CodingAgentExtensionRunBridge;
		const askUserQuestionRuntime = {
			isEnabled: () => false,
		} satisfies CodingAgentAskUserQuestionExtensionRuntime;
		const memoryController = {} as CodingAgentMemoryController;
		const memoryRuntime = {
			observe: vi.fn(),
			dispose: vi.fn(),
		} as unknown as CodingAgentMemoryRolloverRuntime;
		const contextRuntime = {
			dispose() {
				contextDisposals += 1;
			},
		} as unknown as CodingAgentContextRuntime;
		const todoRuntime = {
			async dispose() {
				todoDisposals += 1;
			},
		} as unknown as CodingAgentTodoRuntime;
		const sessionExtensions = await SessionExtensionComposition.create({
			definitions: [
				createCodingAgentBackgroundWorkSessionExtension(),
				createCodingAgentPluginConfigurationSessionExtension(),
				{
					id: "test.todo",
					create: () => ({ contributions: [], dispose: () => todoRuntime.dispose() }),
				},
			],
		});
		const turnCapabilityAssembly = {
			async dispose() {
				turnDisposals += 1;
			},
			capabilities: {},
			promptAdapter: {},
			readAvailableTools: () => new Map(),
			readPluginActiveToolNames: () => undefined,
		} as unknown as CodingAgentTurnCapabilitySessionAssembly;
		const overlay = {
			clear(sessionId: string) {
				events.push(`clear:${sessionId}`);
			},
		} as unknown as CodingAgentConversationContextOverlay;
		const hookRuntime = {
			async runSessionEnd(cause: string) {
				events.push(`end:${cause}`);
				if (cause === "switch_session") throw new Error("private hook failure details");
			},
			markSessionStart(source: string) {
				events.push(`start:${source}`);
			},
		} as unknown as EcosystemHookRuntime;

		indexes.pluginMcpRuntimes.set(activeSessionId, pluginMcpRuntime);
		indexes.executionRuntimes.set(activeSessionId, executionRuntime);
		indexes.configurationStates.set(activeSessionId, configurationState);
		indexes.resourceContexts.set(activeSessionId, resourceContext);
		const lifecycle = createCodingAgentSessionResourceLifecycle({
			toolDisclosure: new CodingAgentToolDisclosureRuntime({ readMcpCatalog: () => [] }),
			session: {
				initialSessionId: activeSessionId,
				readSessionId: () => activeSessionId,
				cwd: "C:\\workspace",
			},
			conversation: createConversationResources(),
			resourceContext,
			indexes,
			hookRuntime,
			extensionEvents,
			conversationContextOverlay: overlay,
			modelRuntime: {} as RuntimeModel,
			contextRuntime,
			memoryRuntime,
			memoryController,
			sessionExtensions,
			todoToolRegistration: { tool: { name: "todo" } } as unknown as CodingAgentRuntimeToolRegistration,
			todoEnabled: true,
			executionRuntime,
			configurationState,
			pluginConfigurationRuntime: {
				bindSession() {},
				dispose() {},
			} as unknown as CodingAgentPluginConfigurationRuntime,
			pluginMcpRuntime,
			codingTools: {} as CodingToolsRuntimeComposition,
			specializedToolRegistrations: [],
			activation: { mode: "explicit", toolNames: [] },
			knowledgeAvailable: true,
			backgroundTasksAvailable: true,
			askUserQuestionRuntime,
			observationPublisher,
		});
		const prepared = lifecycle.prepareTurnCapabilityAssembly(turnCapabilityAssembly);
		const resources = prepared.activate({
			snapshotProvider: {
				acquire: async () => {
					throw new Error("snapshot acquisition is not expected in this lifecycle test");
				},
			},
			acquirePreviewSnapshot: async () => {
				throw new Error("preview acquisition is not expected in this lifecycle test");
			},
			rebindSession: async (sessionId) => {
				events.push(`agent:${sessionId}`);
			},
			dispose: () => prepared.dispose(),
		});
		expect(indexes.extensionEventBridges.get("source")).toBe(extensionEvents);
		expect(indexes.memoryControllers.get("source")).toBe(memoryController);

		expect(resources.sessionId).toBe("source");
		expect(indexes.pluginMcpRuntimes.get("source")).toBe(pluginMcpRuntime);
		expect(indexes.executionRuntimes.get("source")).toBe(executionRuntime);

		await lifecycle.hookController.end("switch_session");
		expect(observations).toHaveLength(1);
		expect(observations[0]).toMatchObject({
			token: CODING_AGENT_LIFECYCLE_ISSUE_OBSERVATION,
			payload: {
				operation: "session-end-hook",
				cause: "switch_session",
				failure: { category: "error", errorName: "Error" },
			},
		});
		expect(JSON.stringify(observations[0])).not.toContain("private hook failure details");
		lifecycle.hookController.start("resume");
		await expect(prepared.dispose()).rejects.toThrow("transient release failure");
		expect([turnDisposals, executionDisposals, pluginDisposals, todoDisposals, contextDisposals]).toEqual([
			1, 1, 1, 1, 1,
		]);
		expect(indexes.executionRuntimes.get("source")).toBeUndefined();

		await expect(prepared.dispose()).resolves.toBeUndefined();
		expect(indexes.pluginMcpRuntimes.get("source")).toBeUndefined();
		expect(indexes.extensionEventBridges.get("source")).toBeUndefined();
		expect([turnDisposals, executionDisposals, pluginDisposals, todoDisposals, contextDisposals]).toEqual([
			1, 1, 2, 1, 1,
		]);
	});
});

function createIndexes(): CodingAgentSessionResourceIndexes {
	return {
		pluginMcpRuntimes: new InMemoryRuntimeSessionValueIndex<CodingAgentPluginMcpRuntime>(),
		executionRuntimes: new InMemoryRuntimeSessionValueIndex<CodingAgentSessionExecutionRuntime>(),
		configurationStates: new InMemoryRuntimeSessionValueIndex<CodingAgentSessionConfigurationState>(),
		resourceContexts: new InMemoryRuntimeSessionValueIndex<RuntimeResourceContext>(),
		extensionEventBridges: new InMemoryRuntimeSessionValueIndex<CodingAgentExtensionRunBridge>(),
		memoryControllers: new InMemoryRuntimeSessionValueIndex<CodingAgentMemoryController>(),
		hookSessionControllers: new InMemoryRuntimeSessionValueIndex(),
		mcpRefreshObservedSessions: new InMemoryRuntimeSessionMarkerIndex(),
	};
}

function createConversationResources() {
	return {
		resolveConversationPath: (sessionId: string) => `C:\\conversations\\${sessionId}.sqlite`,
		resolveSessionDirectory: (_sessionId: string) => "C:\\conversations",
		resolveSessionPath: (sessionId: string) => `C:\\conversations\\${sessionId}.sqlite`,
	};
}
