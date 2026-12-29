import { join } from "node:path";
import { getAgentDir } from "@pi-square/coding-agent/config";
import { createNodeLegacySessionHost } from "@pi-square/runtime-node/host";

export function createDesktopHistoricalSessionHost(defaultCwd = process.cwd()) {
	return createNodeLegacySessionHost({
		defaultCwd,
		sessionsDirectory: join(getAgentDir(), "sessions"),
	});
}
