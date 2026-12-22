import { ipcMain, type WebContents } from "electron";
import { PLUGIN_CONTRIBUTION_CHANNELS as channels } from "../../shared/plugin-ipc.js";
import { bindPluginContributionPage } from "../plugins/plugin-contribution-page.js";

const responses = [
	[channels.TOOL_RESPONSE, "tool"],
	[channels.HOOK_RESPONSE, "hook"],
	[channels.CONTINUATION_RESPONSE, "continuation"],
	[channels.SYSTEM_PROMPT_RESPONSE, "system-prompt"],
] as const;

export function registerPluginContributionPageIpc(contents: WebContents) {
	const page = bindPluginContributionPage(contents);
	ipcMain.handle(channels.HOST_READY, (event) => page.ready(event));
	for (const [channel, kind] of responses) {
		ipcMain.handle(channel, (event, id: unknown, result: unknown) => {
			if (typeof id !== "string" || !id.trim()) throw new Error("Invalid requestId");
			page.respond(event, kind, id, result);
		});
	}
	return () => {
		ipcMain.removeHandler(channels.HOST_READY);
		for (const [channel] of responses) ipcMain.removeHandler(channel);
		page.dispose();
	};
}
