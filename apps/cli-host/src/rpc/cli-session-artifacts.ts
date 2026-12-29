import { join } from "node:path";
import { createNodeBackgroundTaskStorage, type NodeBackgroundTaskStorage } from "@pi-square/runtime-node/coding";
import { resolveSessionArtifactDirectory } from "@pi-square/runtime-node/host";

const TOOL_RESULTS_DIRECTORY = "tool-results";
const BACKGROUND_TASKS_DIRECTORY = "background-tasks";

/** 后台任务的输出与快照，跨 CLI 进程保留，恢复会话后模型仍能按原任务 id 读取。 */
export function createCliBackgroundTaskStorage(agentDir: string): NodeBackgroundTaskStorage {
	return createNodeBackgroundTaskStorage({ root: join(agentDir, BACKGROUND_TASKS_DIRECTORY) });
}

/** 沙箱里只读放行的本会话产物目录：工具的完整结果与后台任务日志。 */
export function resolveCliSessionReadOnlyRoots(agentDir: string, sessionId: string): readonly string[] {
	return [
		resolveSessionArtifactDirectory(join(agentDir, TOOL_RESULTS_DIRECTORY), sessionId),
		createCliBackgroundTaskStorage(agentDir).sessionDirectory(sessionId),
	];
}
