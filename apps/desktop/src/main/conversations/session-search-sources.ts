import { isAbsolute, relative, resolve } from "node:path";
import type { RuntimeHost } from "@pi-square/runtime-core";
import { isSshProjectUri, normalizeProjectCwd } from "@pi-square/ssh-transport";
import type { DesktopRuntimeHost } from "../agent-runtime/desktop-runtime-host.js";
import {
	DEFAULT_CONVERSATION_CWD,
	DEFAULT_IM_CONVERSATION_CWD,
	KB_PROCESSING_CWD,
	readDesktopConfig,
} from "../config/desktop-config-store.js";
import { isConversationCwd, resolveSessionDirForCwd } from "./session-paths.js";
import type { SessionSearchSource } from "./session-search-service.js";

type SearchHost = RuntimeHost & Partial<Pick<DesktopRuntimeHost, "batchRecords" | "knowledgeRecords">>;

/** 来源只携带分桶信息；用户实际搜索时才通过同一个宿主查目录，不从项目文件推断授权。 */
export async function listDesktopSessionSearchSources(runtime: SearchHost): Promise<SessionSearchSource[]> {
	const config = await readDesktopConfig();
	const { batchRecords: batch, knowledgeRecords: knowledge } = runtime;
	const sources: SessionSearchSource[] = [
		{
			cwd: DEFAULT_CONVERSATION_CWD,
			kind: "conversation",
			sessionDir: resolveSessionDirForCwd(DEFAULT_CONVERSATION_CWD),
		},
		{
			cwd: DEFAULT_IM_CONVERSATION_CWD,
			kind: "claw",
			sessionDir: resolveSessionDirForCwd(DEFAULT_IM_CONVERSATION_CWD),
		},
	];
	for (const { path, name } of config.projects) {
		if (path === KB_PROCESSING_CWD || path === knowledge?.cwd) continue;
		if (path === batch?.root) {
			if (!batch.signal.aborted) sources.push({ cwd: path, kind: "batch", name });
			continue;
		}
		// 远端标识大小写敏感，不能通过本机路径解析器生成项目键。
		try {
			const cwd = isSshProjectUri(path) ? normalizeProjectCwd(path, resolve) : path;
			sources.push({ cwd, kind: "project", name });
		} catch {
			// 单条畸形 SSH 登记不能阻断其他来源，也不得当作本地路径再尝试。
		}
	}
	if (knowledge && !knowledge.signal.aborted) sources.push({ cwd: knowledge.cwd, kind: "project" });
	return [...new Map(sources.map((source) => [normalizeProjectCwd(source.cwd, resolve), source])).values()];
}

function isWithin(child: string, parent: string): boolean {
	const rel = relative(resolve(parent), resolve(child));
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** 未知工作区不收窄来源。批量工作区属于任务，不能按项目根做等值过滤。 */
export function narrowSessionSearchSources(
	sources: readonly SessionSearchSource[],
	cwds: readonly (string | undefined)[],
): SessionSearchSource[] {
	if (cwds.some((cwd) => cwd === undefined)) return [...sources];
	const known = cwds.filter((cwd): cwd is string => cwd !== undefined);
	return sources.filter((source) => {
		switch (source.kind) {
			case "batch":
				return true;
			case "conversation":
				return known.some((cwd) => !isSshProjectUri(cwd) && isConversationCwd(cwd));
			case "claw":
				return known.some((cwd) => !isSshProjectUri(cwd) && isWithin(cwd, DEFAULT_IM_CONVERSATION_CWD));
			default:
				return known.some((cwd) => normalizeProjectCwd(cwd, resolve) === normalizeProjectCwd(source.cwd, resolve));
		}
	});
}
