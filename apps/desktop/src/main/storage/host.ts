import { getPiSquareHomePath } from "@pi-square/action-rpc";
import { app, session, shell } from "electron";
import type { DesktopRuntimeHost } from "../agent-runtime/desktop-runtime-host.js";
import { occupiedBatchProjects } from "../batch-tasks/batch-task-executor.js";
import { DEFAULT_CONVERSATION_CWD } from "../config/desktop-config-store.js";
import { getAppLogger } from "../logger.js";
import { peekSharedRuntime } from "../runtime.js";
import { readProcessUsage } from "./process-usage.js";
import { StorageService } from "./storage-service.js";

const log = getAppLogger("storage");

let service: StorageService | undefined;

function currentRuntime() {
	const runtime:
		| (NonNullable<ReturnType<typeof peekSharedRuntime>> &
				Partial<
					Pick<DesktopRuntimeHost, "protectedSessionRoots" | "activeManagedCwd" | "listManagedSearchSessions">
				>)
		| null = peekSharedRuntime();
	return runtime;
}

export function getDesktopStorageService(): StorageService {
	service ??= new StorageService({
		home: getPiSquareHomePath(),
		appDataDir: app.getPath("sessionData"),
		async listManagedSessions() {
			const rows = await currentRuntime()?.listManagedSearchSessions?.(DEFAULT_CONVERSATION_CWD);
			return (rows ?? []).map(({ cwd, path, modifiedAt }) => ({ cwd, sessionPath: path, updatedAt: modifiedAt }));
		},
		activeManagedCwd: (path) => currentRuntime()?.activeManagedCwd?.(path),
		protectedSessionRoots: () => [...(currentRuntime()?.protectedSessionRoots?.() ?? []), ...occupiedBatchProjects()],
		runningSessionPaths: () => currentRuntime()?.getRunningSessionPaths() ?? [],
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
