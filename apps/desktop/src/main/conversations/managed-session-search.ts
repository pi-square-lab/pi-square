import { resolve } from "node:path";
import type { RuntimeHost, SessionHistoryInfo } from "@pi-square/runtime-core";
import { normalizeProjectCwd } from "@pi-square/ssh-transport";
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
	Partial<
		Pick<
			DesktopRuntimeHost,
			| "listManagedSearchSessions"
			| "managedHistorySignal"
			| "readManagedHistory"
			| "batchRecords"
			| "knowledgeRecords"
		>
	>;
type Access = Pick<DesktopConversationService, "resolveSearchAccess" | "onTeamClaim" | "readOnlyRecordsFor">;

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
	const project = request.projectCwd && normalizeProjectCwd(request.projectCwd, resolve);
	const query = normalizeSearchText(request.query);
	const active = new Set(request.activePaths?.filter((path) => !path.toLowerCase().endsWith(".jsonl")));
	if (!query && !active.size) return 0;
	let skipped = 0;
	for (const source of sources) {
		if (source.kind !== "project" && source.kind !== "batch") continue;
		if (request.sourceKind && source.kind !== request.sourceKind) continue;
		if (project && normalizeProjectCwd(source.cwd, resolve) !== project) continue;
		signal.throwIfAborted();
		const batch = source.kind === "batch";
		const records = batch
			? runtime.batchRecords
			: runtime.knowledgeRecords?.cwd === source.cwd
				? runtime.knowledgeRecords
				: undefined;
		if (batch && records?.root !== source.cwd) continue;
		if (records?.signal.aborted) continue;
		let rows: readonly SessionHistoryInfo[];
		try {
			if (records) {
				const listed = await records.list();
				if (records.signal.aborted) continue;
				rows = listed.filter((row) => row.bound === true && row.path === row.familyPath && row.id === row.familyId);
			} else {
				if (!runtime.listManagedSearchSessions) continue;
				rows = await runtime.listManagedSearchSessions(source.cwd);
			}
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
				(!batch && cwd !== source.cwd) ||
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
				if (records && !records.owns(path)) continue;
				const lease = records ? records.signal : runtime.managedHistorySignal?.(id);
				if (!lease) continue;
				const retired = () => signal.aborted || claimed || lease.aborted;
				const current = () => !retired() && conversations.readOnlyRecordsFor(path) === records;
				if (retired()) continue;
				const check = () => conversations.resolveSearchAccess(cwd, path, id, agentId, records);
				let access = await check();
				if (!access?.readHistory || !current()) continue;
				const title = name?.trim() ?? "";
				let match: DesktopSessionSearchMatch | undefined;
				if (!query || normalizeSearchText(title).includes(query)) {
					match = { field: "title", snippet: query ? createSearchSnippet(title, query) : title };
				} else {
					if (!canEnter(row)) break;
					const history = records ? await records.read(path, id, false) : await runtime.readManagedHistory?.(path);
					if (!history || retired()) continue;
					for (let i = 0; i < history.length && !retired(); i += 64) {
						match = matchSearchMessage(extractSearchMessages(history.slice(i, i + 64)), query);
						if (match) break;
						await new Promise<void>((done) => setImmediate(done));
					}
					if (!match || retired()) continue;
					access = await check();
				}
				if (!access?.readHistory || !current()) continue;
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
					sourceKind: source.kind,
					sourceCwd: source.cwd,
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
	// 即便在最后一项的异步读取中取消，也不向上层返回正常完成。
	signal.throwIfAborted();
	return skipped;
}
