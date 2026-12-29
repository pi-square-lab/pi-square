import { rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { runtimeError } from "@pi-square/runtime-core";
import { getAppLogger } from "../logger.js";
import { getDesktopTurnSnapshotStore } from "../turn-changes/index.js";
import { emitConversationListChanged } from "./conversation-list-events.js";
import { assertOrdinaryConversationPath } from "./conversation-ownership-guard.js";
import { forgetConversations } from "./conversation-tags-store.js";
import { hasProtectedSessionStorage, inspectSessionPath } from "./session-directory-protection.js";
import { isConversationWorkspaceDirEntry, resolveSessionListCwd } from "./session-paths.js";
import { forgetSessionPins } from "./session-pins-store.js";

const log = getAppLogger("session");

export interface DesktopSessionCommandsDependencies {
	readonly runtime: {
		resolveSessionAccess(sessionPath: string): Promise<{ delete: boolean; rename: boolean } | undefined>;
		deleteSession(sessionPath: string): Promise<void>;
		renameSession(sessionPath: string, name: string): Promise<void>;
	};
	/** 仅由桌面宿主查验受管归属，不能从路径或文件内容推断工作区。 */
	resolveManagedSession(sessionPath: string): Promise<{ path: string; familyPath: string; cwd: string } | undefined>;
	/** 自动化在 scheduler 里，它反过来依赖本目录，所以由调用方接上（ADR-0127）。 */
	readonly onSessionsDeleted: (isDeleted: (sessionPath: string) => boolean) => void;
	/** 消息问答批注挂着模型运行时，同样由调用方接上。 */
	readonly forgetAnnotations: (sessionPath: string) => Promise<void>;
	readonly assertOrdinary?: (sessionPath: string) => Promise<unknown>;
	readonly removeDirectory?: (dir: string) => Promise<void>;
	readonly forgetUserMarks?: (sessionPaths: readonly string[]) => void;
	readonly emitListChanged?: typeof emitConversationListChanged;
}

export interface DesktopSessionCommands {
	/** Runtime 确认删除后，清理专属工作目录、置顶、标签、批注与自动化绑定，并通知会话列表。 */
	delete(sessionPath: string): Promise<void>;
	rename(sessionPath: string, name: string): Promise<void>;
}

/** 只允许受管族的物理入口；名称仅用于提前拒绝，不能授予操作权限。 */
function isFamilyPath(path: string): boolean {
	return basename(path) === "session.sqlite" && /^[a-f0-9]{64}\.pi$/.test(basename(dirname(path)));
}

/** 侧边栏和配对的手机共用，Agent Team 名下的会话由团队自己管理。 */
export function createDesktopSessionCommands(deps: DesktopSessionCommandsDependencies): DesktopSessionCommands {
	const assertOrdinary = deps.assertOrdinary ?? assertOrdinaryConversationPath;
	const removeDirectory = deps.removeDirectory ?? ((dir) => rm(dir, { recursive: true, force: true }));
	const forgetUserMarks =
		deps.forgetUserMarks ??
		((paths) => {
			forgetSessionPins(paths);
			forgetConversations(paths);
		});
	const emitListChanged = deps.emitListChanged ?? emitConversationListChanged;

	async function authorize(path: string, operation: "delete" | "rename") {
		const initial = isFamilyPath(path) ? await inspectSessionPath(path, "file") : "unsafe";
		if (typeof initial === "string") throw runtimeError("INVALID_REQUEST", "Unowned Desktop session path", false);
		const row = await deps.resolveManagedSession(path);
		if (!row || row.path !== path || row.familyPath !== path || !row.cwd)
			throw runtimeError("INVALID_REQUEST", "Unowned Desktop session path", false);
		await assertOrdinary(path);
		const access = await deps.runtime.resolveSessionAccess(path);
		if (access?.[operation] !== true)
			throw runtimeError("INVALID_REQUEST", `Session does not support ${operation}: ${path}`, false, "runtime");
		// 查询归属和权限期间可能发生替换，写入前不能沿用旧的路径检查。
		const latest = await inspectSessionPath(path, "file");
		if (typeof latest === "string" || latest.identity !== initial.identity)
			throw runtimeError("INVALID_REQUEST", "Desktop session path changed", false);
		return row.cwd;
	}

	return {
		async delete(sessionPath) {
			const cwd = await authorize(sessionPath, "delete");
			await deps.runtime.deleteSession(sessionPath);
			await deps.forgetAnnotations(sessionPath);
			await getDesktopTurnSnapshotStore()
				.deleteSessionSnapshots(sessionPath)
				.catch((error: unknown) => {
					log.warn("failed to remove turn snapshots for deleted session", sessionPath, error);
				});
			deps.onSessionsDeleted((path) => path === sessionPath);
			forgetUserMarks([sessionPath]);
			if (
				isConversationWorkspaceDirEntry(dirname(cwd), basename(cwd)) &&
				!(await hasProtectedSessionStorage(cwd, "artifacts"))
			) {
				await removeDirectory(resolve(cwd)).catch((error: unknown) => {
					log.error("failed to remove conversation sub cwd", cwd, error);
				});
			}
			emitListChanged({ cwd: resolveSessionListCwd(cwd), sessionPath });
		},
		async rename(sessionPath, name) {
			const cwd = await authorize(sessionPath, "rename");
			await deps.runtime.renameSession(sessionPath, name);
			emitListChanged({ cwd: resolveSessionListCwd(cwd), sessionPath });
		},
	};
}

/** 清空只消费受管目录授权，不列举磁盘或清扫剩余内容。 */
export async function clearDefaultSessions(options: {
	dir: string;
	commands: Pick<DesktopSessionCommands, "delete">;
	runningPaths(): readonly string[];
	list(): Promise<readonly { path: string; access: { delete: boolean } }[]>;
	onError: (sessionPath: string, error: unknown) => void;
}): Promise<"running" | "incomplete" | undefined> {
	const { dir } = options;
	const busy = () =>
		options.runningPaths().some((path) => {
			const rel = relative(dir, path);
			return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
		});
	if (busy()) return "running";
	const initial = await inspectSessionPath(dir, "directory");
	if (initial === "unsafe") return "incomplete";
	if (initial === "missing") return;
	const sessions = await options.list();
	const seen = new Set<string>();
	let incomplete = false;
	for (const { path, access } of sessions) {
		if (access.delete !== true || seen.has(path) || !isFamilyPath(path) || dirname(dirname(path)) !== dir) {
			incomplete = true;
			continue;
		}
		seen.add(path);
		try {
			const latest = await inspectSessionPath(dir, "directory");
			if (typeof latest === "string" || latest.identity !== initial.identity) return "incomplete";
			if (typeof (await inspectSessionPath(path, "file")) === "string") {
				incomplete = true;
				continue;
			}
			if (busy()) return "running";
			// Runtime 在实际删除时重新核对能力并释放原句柄；不能提前按 cwd 关闭其它会话。
			await options.commands.delete(path);
		} catch (error) {
			incomplete = true;
			options.onError(path, error);
		}
	}
	return incomplete ? "incomplete" : undefined;
}
