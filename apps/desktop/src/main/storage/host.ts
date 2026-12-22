import { getTengenHomePath } from "@tengen/action-rpc";
import { app, session, shell } from "electron";
import type { DesktopRuntimeHost } from "../agent-runtime/desktop-runtime-host.js";
import { occupiedBatchProjects } from "../batch-tasks/batch-task-executor.js";
import { DEFAULT_CONVERSATION_SESSION_DIR } from "../config/desktop-config-store.js";
import { runningSessionCwd } from "../conversations/session-paths.js";
import { getAppLogger } from "../logger.js";
import { getSharedRuntime } from "../runtime.js";
import { readProcessUsage } from "./process-usage.js";
import { StorageService } from "./storage-service.js";

const log = getAppLogger("storage");

let service: StorageService | undefined;

export function getDesktopStorageService(): StorageService {
	service ??= new StorageService({
		home: getTengenHomePath(),
		appDataDir: app.getPath("sessionData"),
		conversationSessionDir: DEFAULT_CONVERSATION_SESSION_DIR,
		readSessionCwd: (path) => runningSessionCwd(getSharedRuntime(), path),
		protectedSessionRoots: () => {
			const runtime: ReturnType<typeof getSharedRuntime> &
				Partial<Pick<DesktopRuntimeHost, "protectedSessionRoots">> = getSharedRuntime();
			return [...(runtime.protectedSessionRoots?.() ?? []), ...occupiedBatchProjects()];
		},
		runningSessionPaths: () => getSharedRuntime().getRunningSessionPaths(),
		readProcessUsage,
		clearAppCache: async () => {
			await session.defaultSession.clearCache();
			await session.defaultSession.clearCodeCaches({});
		},
		trash: (path) => shell.trashItem(path),
		onError: (path, error) => log.warn("storage operation failed", { path, error: String(error) }),
	});
	return service;
}
