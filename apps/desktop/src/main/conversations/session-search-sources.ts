import { resolve } from "node:path";
import type { RuntimeHost } from "@pi-square/runtime-core";
import { isSshProjectUri, normalizeProjectCwd } from "@pi-square/ssh-transport";
import type { DesktopSessionSearchSource } from "../../shared/session-search.js";
import type { DesktopRuntimeHost } from "../agent-runtime/desktop-runtime-host.js";
import {
	DEFAULT_CONVERSATION_CWD,
	DEFAULT_IM_CONVERSATION_CWD,
	KB_PROCESSING_CWD,
	readDesktopConfig,
} from "../config/desktop-config-store.js";

type SearchHost = RuntimeHost & Partial<Pick<DesktopRuntimeHost, "batchRecords" | "knowledgeRecords">>;

/** 来源只携带分桶信息；用户实际搜索时才通过同一个宿主查目录，不从项目文件推断授权。 */
export async function listDesktopSessionSearchSources(runtime: SearchHost): Promise<DesktopSessionSearchSource[]> {
	const config = await readDesktopConfig();
	const { batchRecords: batch, knowledgeRecords: knowledge } = runtime;
	const sources: DesktopSessionSearchSource[] = [
		{
			cwd: DEFAULT_CONVERSATION_CWD,
			kind: "conversation",
		},
		{
			cwd: DEFAULT_IM_CONVERSATION_CWD,
			kind: "claw",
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
