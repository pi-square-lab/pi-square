import { resolve } from "node:path";
import type { RuntimeHost, SessionHistoryInfo } from "@tengen/runtime-core";
import type {
	DesktopSessionSearchMatch,
	DesktopSessionSearchRequest,
	DesktopSessionSearchResult,
} from "../../shared/session-search.js";
import { compareSearchSessions } from "../../shared/session-search-results.js";
import { createSearchSnippet } from "../../shared/session-search-text.js";
import type { DesktopRuntimeHost } from "../agent-runtime/desktop-runtime-host.js";
import type { DesktopConversationService } from "./desktop-conversation-service.js";
import type { SessionSearchSource } from "./session-search-service.js";
import { extractSearchMessages, matchSearchMessage, normalizeSearchText } from "./session-search-text.js";

type SearchRuntime = RuntimeHost &
	Partial<Pick<DesktopRuntimeHost, "listManagedSearchSessions" | "managedHistorySignal" | "readManagedHistory">>;
type Access = Pick<DesktopConversationService, "resolveSearchAccess" | "onTeamClaim">;

/** 受管正文不经过文件 Worker、mtime 缓存或恢复入口，只保留当前检查的一条历史。 */
export async function searchManagedSessions(
	runtime: SearchRuntime,
	conversations: Access,
	request: DesktopSessionSearchRequest,
	sources: readonly SessionSearchSource[],
	signal: AbortSignal,
	emit: (result: DesktopSessionSearchResult) => void,
	canEnter: (row: SessionHistoryInfo) => boolean = () => true,
) {
	if (!runtime.listManagedSearchSessions || (request.sourceKind && request.sourceKind !== "project")) return 0;
	const query = normalizeSearchText(request.query);
	const active = new Set(request.activePaths?.filter((path) => !path.toLowerCase().endsWith(".jsonl")));
	if (!query && !active.size) return 0;
	let skipped = 0;
	for (const source of sources) {
		if (source.kind !== "project" || (request.projectCwd && resolve(source.cwd) !== resolve(request.projectCwd)))
			continue;
		signal.throwIfAborted();
		let rows: readonly SessionHistoryInfo[];
		try {
			rows = await runtime.listManagedSearchSessions(source.cwd);
		} catch (error) {
			if (signal.aborted) throw error;
			skipped++;
			continue;
		}
		for (const row of [...rows].sort(compareSearchSessions)) {
			signal.throwIfAborted();
			if (!canEnter(row)) break;
			const { id, path, cwd, agentId, name, modifiedAt, createdAt } = row;
			if (
				!id ||
				!agentId ||
				cwd !== source.cwd ||
				path.toLowerCase().endsWith(".jsonl") ||
				(!query && !active.has(path)) ||
				(request.modifiedFrom !== undefined && !(modifiedAt >= request.modifiedFrom)) ||
				(request.modifiedBefore !== undefined && !(modifiedAt < request.modifiedBefore))
			)
				continue;
			let claimed = false;
			const off = conversations.onTeamClaim(path, () => {
				claimed = true;
			});
			try {
				const lease = runtime.managedHistorySignal?.(id);
				if (!lease) continue;
				const retired = () => signal.aborted || claimed || lease.aborted;
				if (retired()) continue;
				const check = () => conversations.resolveSearchAccess(cwd, path, id, agentId);
				let access = await check();
				if (retired() || !access?.readHistory) continue;
				const title = name?.trim() ?? "";
				let match: DesktopSessionSearchMatch | undefined;
				if (!query || normalizeSearchText(title).includes(query)) {
					match = { field: "title", snippet: query ? createSearchSnippet(title, query) : title };
				} else {
					// 文件命中可能在查权期间填满全局窗口；按当前时间顺序重新判断。
					if (!canEnter(row)) break;
					const history = await runtime.readManagedHistory?.(path);
					if (!history || retired()) continue;
					for (let i = 0; i < history.length && !retired(); i += 64) {
						match = matchSearchMessage(extractSearchMessages(history.slice(i, i + 64)), query);
						if (match) break;
						await new Promise<void>((done) => setImmediate(done));
					}
					if (!match || retired()) continue;
					access = await check();
				}
				if (!access?.readHistory || retired()) continue;
				// 不把内部族路径、修订和最后一条消息附加给搜索结果。
				emit({
					session: {
						id,
						path,
						cwd,
						agentId,
						name,
						modifiedAt,
						createdAt,
						firstMessage: row.firstMessage.slice(0, 200),
						access,
					},
					sourceKind: "project",
					sourceCwd: cwd,
					sourceName: source.name,
					match,
				});
			} catch (error) {
				if (signal.aborted) throw error;
				skipped++;
			} finally {
				off?.();
			}
		}
	}
	return skipped;
}
