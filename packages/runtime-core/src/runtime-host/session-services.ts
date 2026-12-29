import type { ProjectInfo, RuntimeSandboxGrantInfo, SessionHistoryInfo } from "../contracts.js";

/** Host path behavior used by RuntimeHost without assuming a filesystem implementation. */
export interface RuntimeHostPathServices {
	normalize(path: string): string;
	ensureDirectory(path: string): Promise<void>;
}

/** Session-scoped sandbox grant storage shared by RuntimeHost and platform tools. */
export interface RuntimeSandboxGrantStore {
	list(sessionId: string): readonly RuntimeSandboxGrantInfo[];
	revoke(sessionId: string, grantId: string): boolean;
	revokeAll(sessionId: string): number;
	clear(sessionId: string): void;
}

/** 进程级共享模型资源；具体 Registry 只存在于 Composition Adapter。 */
export interface RuntimeSharedModelController {
	refreshAuth(token: string | undefined): Promise<void>;
	refreshInBackground(): void;
}

/** 离线会话目录服务；不负责活动 Session 的创建、锁或生命周期。 */
export interface RuntimeSessionCatalog {
	ownsSession(sessionPath: string): Promise<boolean>;
	listProjects(): Promise<readonly ProjectInfo[]>;
	listSessions(cwd: string, sessionDir?: string): Promise<readonly SessionHistoryInfo[]>;
	renameSession(sessionPath: string, name: string): Promise<void>;
	deleteSessionArtifacts(sessionPath: string): Promise<void>;
}

/** 宿主针对一个既有会话实际暴露的能力；不包含存储格式或 Backend 名称。 */
export interface RuntimeSessionAccess {
	readonly readHistory: boolean;
	readonly resume: boolean;
	readonly rename: boolean;
	readonly delete: boolean;
}

export interface RuntimeSessionAccessResolver {
	resolve(sessionPath: string): Promise<RuntimeSessionAccess | undefined>;
}
