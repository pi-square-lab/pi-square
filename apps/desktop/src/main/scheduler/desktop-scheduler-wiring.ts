import type { RuntimeHost } from "@pi-square/runtime-core";
import { isConversationCwd } from "../conversations/session-paths.js";
import { DEFAULT_CONVERSATION_CWD, readDesktopConfig } from "../ipc/fs.js";
import { sameProjectPath } from "../projects/project-path.js";
import { syncTaskSchedule, unscheduleTaskInCron } from "./scheduler.js";
import type { SchedulerServiceDependencies } from "./scheduler-service.js";

/** 项目仍在侧边栏（含归档）才算可用；「对话」恒可用。 */
async function isKnownProject(cwd: string): Promise<boolean> {
	if (isConversationCwd(cwd)) return true;
	const config = await readDesktopConfig();
	return [...(config.projects ?? []), ...(config.archivedProjects ?? [])].some((project) =>
		sameProjectPath(project.path, cwd),
	);
}

export function createDesktopSchedulerDependencies(getRuntime: () => RuntimeHost): SchedulerServiceDependencies {
	return {
		getRuntime,
		syncTask: syncTaskSchedule,
		unscheduleTask: unscheduleTaskInCron,
		isKnownProject,
		sameProjectPath,
		conversationCwd: DEFAULT_CONVERSATION_CWD,
	};
}
