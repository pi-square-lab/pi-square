import type { WebContents } from "electron";
import {
	type DesktopSessionSearchEvent,
	type DesktopSessionSearchRequest,
	type DesktopSessionSearchResult,
	SESSION_SEARCH_CHANNELS,
} from "../../shared/session-search.js";
import {
	compareSearchSessions,
	MAX_SESSION_SEARCH_RESULTS,
	mergeSessionSearchResults,
} from "../../shared/session-search-results.js";
import { getSharedRuntime } from "../runtime.js";
import { onConversationListChanged } from "./conversation-list-events.js";
import { getDesktopConversationService } from "./desktop-conversation-service.js";
import { searchManagedSessions } from "./managed-session-search.js";
import { resolveDesktopRuntimeSessionRoots } from "./session-catalog-roots.js";
import { readSessionCwdFromHeader } from "./session-paths.js";
import { SessionSearchController } from "./session-search-controller.js";
import type { SessionSearchSource } from "./session-search-service.js";
import { listDesktopSessionSearchSources, narrowSessionSearchSources } from "./session-search-sources.js";
import { SessionSearchWorkerClient } from "./session-search-worker-client.js";

const worker = new SessionSearchWorkerClient();
onConversationListChanged(() => worker.invalidate());
const file = (path: string) => path.toLowerCase().endsWith(".jsonl");

async function searchFiles(
	requestId: string,
	request: DesktopSessionSearchRequest,
	allSources: SessionSearchSource[],
	publish: (results: DesktopSessionSearchResult[]) => void,
	signal: AbortSignal,
): Promise<Pick<DesktopSessionSearchEvent, "skipped" | "error">> {
	const activePaths = request.query ? undefined : request.activePaths?.filter(file);
	if (!request.query && !activePaths?.length) return {};
	const selected = activePaths?.length
		? narrowSessionSearchSources(
				allSources,
				await Promise.all(activePaths.map((path) => readSessionCwdFromHeader(path).catch(() => undefined))),
			)
		: allSources;
	signal.throwIfAborted();
	// 内联批次不会再走文件目录枚举，路径和执行模式映射也必须在发送前过滤。
	const sources = selected.map((source) => ({
		...source,
		sessions: source.sessions?.filter((row) => file(row.path)),
		executionModeByPath:
			source.executionModeByPath && new Map([...source.executionModeByPath].filter(([path]) => file(path))),
	}));
	return new Promise((done, reject) => {
		let chain = Promise.resolve();
		let stopped = false;
		const cancel = worker.start(
			{
				type: "start",
				requestId,
				request: { ...request, activePaths },
				sources,
				roots: resolveDesktopRuntimeSessionRoots(),
			},
			(event) => {
				chain = chain
					.then(async () => {
						if (signal.aborted || stopped) return;
						const checked = await Promise.all(
							(event.results ?? []).map(async (result) => {
								if (!file(result.session.path)) return;
								const access = await getSharedRuntime().resolveSessionAccess(result.session.path);
								return access?.readHistory ? { ...result, session: { ...result.session, access } } : undefined;
							}),
						);
						if (signal.aborted) return;
						publish(checked.filter((result) => result !== undefined));
						if (event.done) {
							stopped = true;
							signal.removeEventListener("abort", abort);
							done({ skipped: event.skipped, error: event.error });
						}
					})
					.catch((error: unknown) => {
						stopped = true;
						cancel();
						signal.removeEventListener("abort", abort);
						reject(error);
					});
			},
		);
		const abort = () => {
			cancel();
			done({});
		};
		signal.addEventListener("abort", abort, { once: true });
	});
}

export const desktopSessionSearch = new SessionSearchController({
	send: (owner, event) => (owner as WebContents).send(SESSION_SEARCH_CHANNELS.event, event),
	run: async (requestId, request, emit, signal) => {
		const sources = await listDesktopSessionSearchSources();
		signal.throwIfAborted();
		const search = Boolean(request.query || request.activePaths?.length);
		emit({ requestId, sources: sources.map(({ cwd, kind, name }) => ({ cwd, kind, name })), done: !search });
		if (!search || signal.aborted) return;
		const limit = request.limit ?? MAX_SESSION_SEARCH_RESULTS;
		let newest: DesktopSessionSearchResult[] = [];
		const publish = (results: DesktopSessionSearchResult[]) => {
			if (signal.aborted || !results.length) return;
			newest = mergeSessionSearchResults(newest, results, limit);
			const accepted = results.filter((result) => newest.includes(result));
			if (accepted.length) emit({ requestId, results: accepted, done: false });
		};
		// 两路独立读取，任何一侧失败都不能让另一侧在终态之后继续推送。
		const runtime = getSharedRuntime();
		const conversations = getDesktopConversationService();
		const [files, managed] = await Promise.allSettled([
			searchFiles(requestId, request, sources, publish, signal),
			searchManagedSessions(
				runtime,
				conversations,
				request,
				sources,
				signal,
				(result) => publish([result]),
				(row) => newest.length < limit || compareSearchSessions(row, newest[newest.length - 1].session) < 0,
			),
		]);
		if (signal.aborted) return;
		if (files.status === "rejected" || managed.status === "rejected") throw new Error("Session search failed");
		emit({
			requestId,
			done: true,
			limited: newest.length >= limit,
			skipped: (files.value.skipped ?? 0) + managed.value,
			error: files.value.error,
		});
	},
});
