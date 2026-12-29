import { codingAgentSessionShardPath } from "@pi-square/coding-agent/bootstrap";
import type { RuntimeConversationSessionRoot } from "@pi-square/runtime-node/conversation";
import {
	DEFAULT_CONVERSATION_CWD,
	DEFAULT_CONVERSATION_SESSION_DIR,
	DEFAULT_IM_CONVERSATION_CWD,
	DEFAULT_IM_CONVERSATION_SESSION_DIR,
	KB_PROCESSING_CWD,
	KB_PROCESSING_SESSION_DIR,
	readConfigSync,
} from "../config/desktop-config-store.js";

export function resolveDesktopRuntimeSessionRoots(): RuntimeConversationSessionRoot[] {
	const config = readConfigSync();
	// 本地和远端都只使用产品分片。不得回探项目内的旧会话目录。
	const projectRoots = [...config.projects, ...config.archivedProjects].map(({ path }) => ({
		cwd: path,
		sessionDir: codingAgentSessionShardPath(path),
	}));
	return [
		{
			cwd: DEFAULT_CONVERSATION_CWD,
			sessionDir: DEFAULT_CONVERSATION_SESSION_DIR,
		},
		{
			cwd: DEFAULT_IM_CONVERSATION_CWD,
			sessionDir: DEFAULT_IM_CONVERSATION_SESSION_DIR,
		},
		{
			cwd: KB_PROCESSING_CWD,
			sessionDir: KB_PROCESSING_SESSION_DIR,
		},
		...projectRoots,
	];
}
