import { readFileSync } from "node:fs";
import { join } from "node:path";
import { discoverMcp, type McpGrant, mcpEndpoint } from "@pi-square/cli-host/durable/text-binding";
import { CONFIG_DIR_NAME } from "@pi-square/coding-agent/config";
import { type BrowserWindow, dialog } from "electron";
import { mainT } from "../i18n/index.js";
import { validateMcpConfig } from "../mcp-config-validation.js";

// 使用项目设置的原始值，不解析环境变量、兼容配置或全局同名服务。
function endpoints(cwd: string) {
	const file = join(cwd, CONFIG_DIR_NAME, "mcp.json");
	const config = validateMcpConfig(JSON.parse(readFileSync(file, "utf8")));
	return Object.entries(config.mcpServers).flatMap(([server, config]) => {
		if (
			config.type !== "http" ||
			config.disabled ||
			config.managedRuntimeId ||
			config.oauthClientId ||
			config.oauthDeviceFlow ||
			config.oauthScopes ||
			Object.keys(config.headers ?? {}).length
		)
			return [];
		const endpoint = mcpEndpoint.safeParse({ server, url: config.url });
		return endpoint.success ? [endpoint.data] : [];
	});
}
export function verifyCoexistMcp(cwd: string, grant: McpGrant) {
	if (!endpoints(cwd).some((item) => item.server === grant.server && item.url === grant.url))
		throw new Error("Managed MCP selection changed");
}

export async function chooseCoexistMcp(
	window: BrowserWindow,
	cwd: string,
	resumeOnly: boolean,
): Promise<McpGrant | undefined> {
	const servers = endpoints(cwd);
	if (!servers.length) throw new Error("No local MCP endpoint");
	const cancel = mainT("runtime.cancelManagedProject");
	const choice = await dialog.showMessageBox(window, {
		type: "question",
		message: mainT("runtime.mcpServer"),
		detail: mainT("runtime.mcpDiscovery"),
		buttons: [...servers.map(({ server, url }) => `${server} · ${url}`), cancel],
		defaultId: servers.length,
		cancelId: servers.length,
	});
	const endpoint = servers[choice.response];
	if (!endpoint || window.isDestroyed()) return;
	const tools = await discoverMcp(endpoint);
	if (!tools.length) throw new Error("No compatible MCP tools");
	const selected = await dialog.showMessageBox(window, {
		type: "question",
		message: mainT("runtime.mcpTool"),
		detail: mainT("runtime.mcpToolScope", { endpoint: endpoint.url }),
		buttons: [...tools.map((tool) => tool.name), cancel],
		defaultId: tools.length,
		cancelId: tools.length,
		...(!resumeOnly && { checkboxLabel: mainT("runtime.mcpProvision"), checkboxChecked: false }),
	});
	const tool = tools[selected.response];
	if (!tool || window.isDestroyed()) return;
	return { ...endpoint, tool, provision: !resumeOnly && selected.checkboxChecked };
}
