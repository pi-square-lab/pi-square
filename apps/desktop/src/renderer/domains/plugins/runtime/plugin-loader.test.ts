import type { PluginContext, PluginDefinition } from "@pi-square-lab/plugin-sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	events: [] as string[],
	loadDefinition: vi.fn<() => Promise<PluginDefinition>>(),
	activate: vi.fn<PluginDefinition["activate"]>(),
	deactivate: vi.fn<NonNullable<PluginDefinition["deactivate"]>>(),
	createContext: vi.fn(() => ({}) as PluginContext),
	clearLabels: vi.fn(),
	bindSession: vi.fn(),
	closeRendererSession: vi.fn(),
	logInfo: vi.fn(),
	logError: vi.fn(),
}));

vi.mock("./plugin-agent-context", () => ({
	clearAgentToolLabelsForPlugin: () => {
		mocks.events.push("labels:clear");
		mocks.clearLabels();
	},
	debugPluginAgent: vi.fn(),
}));
vi.mock("./plugin-context", () => ({ createPluginContext: mocks.createContext }));
vi.mock("./plugin-host-apis", () => ({ createPluginSecretsApi: () => ({}) }));
vi.mock("./plugin-module-loader", () => ({
	loadPluginDefinition: mocks.loadDefinition,
}));
vi.mock("./plugin-renderer-capability-host", () => ({
	pluginRendererCapabilityHost: {
		bindSession: mocks.bindSession,
		closeSession: (sessionId: string) => {
			mocks.events.push(`renderer:close:${sessionId}`);
			mocks.closeRendererSession(sessionId);
		},
	},
}));
vi.mock("./plugin-runtime-log", () => ({
	logPluginRuntimeInfo: mocks.logInfo,
	logPluginRuntimeError: mocks.logError,
}));
vi.mock("./plugin-style-loader", () => ({
	loadPluginStyles: () => ({ dispose: () => mocks.events.push("styles:dispose") }),
}));

import { installedPluginFixture } from "../test-support/installed-plugin";
import { loadPlugin } from "./plugin-loader";

const plugin = installedPluginFixture("demo");

let currentEntryUrl: string;

beforeEach(() => {
	currentEntryUrl = plugin.entryUrl;
	mocks.loadDefinition.mockResolvedValue({ activate: mocks.activate, deactivate: mocks.deactivate });
	mocks.events.length = 0;
	vi.clearAllMocks();
	vi.stubGlobal("window", {
		piSquare: {
			plugins: {
				beginAgentContributionsLoad: async () => mocks.events.push("activation:begin"),
				commitAgentContributionsLoad: async () => mocks.events.push("agent:commit"),
				commitAppActionActivation: async () => mocks.events.push("activation:commit"),
				abortAppActionActivation: async () => mocks.events.push("activation:abort"),
				clearAgentContributions: async () => mocks.events.push("agent:clear"),
				getSettings: async () => ({}),
				internalCapabilities: {
					openSession: async (id: string, entryUrl: string) => {
						if (id !== plugin.id || !entryUrl) throw new Error("Missing plugin identity");
						if (entryUrl !== currentEntryUrl) throw new Error("Plugin generation changed");
						return "session-1";
					},
					closeSession: async (sessionId: string) => mocks.events.push(`host:close:${sessionId}`),
				},
			},
		},
	});
});

describe("loadPlugin activation lifecycle", () => {
	it("加载模块期间同版本插件已被替换时，旧代不能激活或获取新代的能力会话", async () => {
		mocks.loadDefinition.mockImplementationOnce(async () => {
			// 加载仍返回旧代模块，但宿主在它完成前已切换同 ID、同版本的制品。
			currentEntryUrl = plugin.entryUrl.replace("reload=first", "reload=second");
			return {
				activate: () => {
					mocks.events.push("stale:activate");
				},
			};
		});
		await expect(loadPlugin(plugin, () => mocks.events.push("local:changed"))).rejects.toThrow(
			"Plugin generation changed",
		);
		expect(mocks.events).toEqual([
			"activation:begin",
			"activation:abort",
			"agent:clear",
			"styles:dispose",
			"labels:clear",
			"local:changed",
		]);
	});

	it("releases plugin cleanup, host contributions, local state, and capability session in order", async () => {
		mocks.activate.mockImplementation(async () => ({
			dispose: () => mocks.events.push("activation:cleanup"),
		}));
		mocks.deactivate.mockImplementation(async () => {
			mocks.events.push("activation:deactivate");
		});

		const loaded = await loadPlugin(plugin, () => mocks.events.push("local:changed"));
		await loaded.dispose();

		expect(mocks.events).toEqual([
			"activation:begin",
			"agent:commit",
			"activation:cleanup",
			"activation:deactivate",
			"agent:clear",
			"styles:dispose",
			"labels:clear",
			"local:changed",
			"renderer:close:session-1",
			"host:close:session-1",
		]);
	});

	it("aborts pending registrations and closes local resources when activation fails", async () => {
		mocks.activate.mockRejectedValue(new Error("activate failed"));
		mocks.deactivate.mockImplementation(async () => {
			mocks.events.push("activation:deactivate");
		});

		await expect(loadPlugin(plugin, () => mocks.events.push("local:changed"))).rejects.toThrow("activate failed");
		expect(mocks.logError).toHaveBeenCalledWith(
			"activation failed",
			expect.objectContaining({
				pluginId: "demo",
				activationId: expect.any(String),
				capabilitySessionId: "session-1",
				stage: "activate",
			}),
			expect.objectContaining({ message: "activate failed" }),
		);
		expect(mocks.events).toEqual([
			"activation:begin",
			"activation:deactivate",
			"activation:abort",
			"agent:clear",
			"styles:dispose",
			"labels:clear",
			"local:changed",
			"renderer:close:session-1",
			"host:close:session-1",
		]);
	});
});
