import type { IpcRenderer, WebUtils } from "electron";
import { expect, it, vi } from "vitest";
import { createPluginsApi } from "../../preload/apis/plugins.js";
import { PLUGIN_MANAGEMENT_CHANNELS } from "../../shared/plugin-ipc.js";
import type { PluginActionService } from "../plugins/plugin-action-service.js";
import { registerPluginManagementIpc } from "./plugin-management.js";

const bridge = vi.hoisted(() => {
	const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
	const mutations: string[] = [];
	return {
		handlers,
		mutations,
		current: { id: "git", activeVersion: "1.0.0", entryUrl: "pi-square-plugin://git/index.js?reload=first" },
		async invoke(channel: string, ...args: unknown[]) {
			const handle = handlers.get(channel);
			if (!handle) throw new Error(`Unregistered channel: ${channel}`);
			return handle({}, ...args);
		},
	};
});
vi.mock("electron", () => ({
	ipcMain: {
		handle: bridge.handlers.set.bind(bridge.handlers),
		removeHandler: bridge.handlers.delete.bind(bridge.handlers),
	},
}));
vi.mock("../capabilities/capability-host.js", () => ({
	getDesktopCapabilityHost: () => ({ adapters: { plugin: {} } }),
}));
vi.mock("../plugins/plugin-dev-watch.js", () => ({ startPluginDevWatch: vi.fn() }));
vi.mock("../plugins/plugin-runtime-service.js", () => ({ refreshAgentPlugins: vi.fn() }));
vi.mock("../plugins/plugin-catalog.js", () => ({ listPlugins: () => [bridge.current] }));
vi.mock("../plugins/plugin-lifecycle-production.js", async () => {
	const { PluginLifecycleService } = await import("../plugins/plugin-lifecycle-service.js");
	return {
		createPluginLifecycleService: () => {
			const record = (id: string) => {
				bridge.mutations.push(id);
				return bridge.current;
			};
			const deps = {
				listPlugins: () => [bridge.current],
				applySetup: record,
				uninstall: record,
				setEnabled: record,
				grantPermissions: record,
				revokePermissions: record,
				grantCommands: record,
				revokeCommands: record,
				reload: record,
				recordEvent: vi.fn(),
				ensureCliProviders: vi.fn(),
				refreshRuntime: vi.fn(),
			};
			return new PluginLifecycleService(
				{ clear: vi.fn() },
				deps as unknown as ConstructorParameters<typeof PluginLifecycleService>[1],
			);
		},
	};
});

it("只对原安装代次执行管理命令；同版本重装后，旧窗口不能再写入或卸载", async () => {
	const unregister = registerPluginManagementIpc({} as PluginActionService);
	try {
		const { plugins } = createPluginsApi({ invoke: bridge.invoke } as IpcRenderer, {} as WebUtils);
		const [{ id, entryUrl }] = await plugins.listAll();
		const setup = { enabled: true, grantedPermissions: [], grantedCommands: [] };
		await plugins.setEnabled(id, true, entryUrl);
		expect(bridge.mutations).toEqual([id]);
		bridge.current = { ...bridge.current, entryUrl: "pi-square-plugin://git/index.js?reload=second" };
		for (const change of [
			() => plugins.setEnabled(id, true, entryUrl),
			() => plugins.applySetup(id, setup, entryUrl),
			() => plugins.grantPermissions(id, ["workspace.read"], entryUrl),
			() => plugins.revokePermissions(id, ["workspace.read"], entryUrl),
			() => plugins.grantCommands(id, ["git"], entryUrl),
			() => plugins.revokeCommands(id, ["git"], entryUrl),
			() => plugins.uninstall(id, entryUrl),
			() => plugins.reload(id, entryUrl),
		])
			await expect(change()).rejects.toThrow("Plugin installation changed");
		await expect(bridge.invoke(PLUGIN_MANAGEMENT_CHANNELS.SET_ENABLED, id, true)).rejects.toThrow(/entry/);
		expect(bridge.mutations).toEqual([id]);
		await plugins.setEnabled(id, true, bridge.current.entryUrl);
		expect(bridge.mutations).toEqual([id, id]);
	} finally {
		unregister();
	}
});
