import type { ExtensionCommandContextActions } from "../../extensions/index.js";
import type { CodingAgentExtensionCommandActionPorts } from "./contracts.js";

export function createCodingAgentExtensionCommandActions(
	ports: CodingAgentExtensionCommandActionPorts,
): ExtensionCommandContextActions {
	return {
		waitForIdle: () => ports.waitForIdle(),
		newSession: async (options) => {
			if (options?.setup) throw new Error("Extension session setup capability is unavailable");
			return ports.newSession(
				options?.parentSession === undefined ? undefined : { parentSession: options.parentSession },
			);
		},
		fork: async (entryId) => {
			const result = await ports.fork(entryId);
			return { cancelled: result.cancelled };
		},
		navigateTree: (targetId, options) => ports.navigateTree(targetId, options),
		switchSession: (sessionPath) => ports.switchSession(sessionPath),
		reload: () => ports.reload(),
	};
}
