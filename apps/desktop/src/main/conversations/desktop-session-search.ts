import type { WebContents } from "electron";
import { type DesktopSessionSearchResult, SESSION_SEARCH_CHANNELS } from "../../shared/session-search.js";
import {
	compareSearchSessions,
	MAX_SESSION_SEARCH_RESULTS,
	mergeSessionSearchResults,
} from "../../shared/session-search-results.js";
import { getSharedRuntime } from "../runtime.js";
import { getDesktopConversationService } from "./desktop-conversation-service.js";
import { searchManagedSessions } from "./managed-session-search.js";
import { SessionSearchController } from "./session-search-controller.js";
import { listDesktopSessionSearchSources } from "./session-search-sources.js";
export const desktopSessionSearch = new SessionSearchController({
	send: (owner, event) => (owner as WebContents).send(SESSION_SEARCH_CHANNELS.event, event),
	run: async (requestId, request, emit, signal) => {
		const runtime = getSharedRuntime();
		const sources = await listDesktopSessionSearchSources(runtime);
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
		const skipped = await searchManagedSessions(
			runtime,
			getDesktopConversationService(),
			request,
			sources,
			signal,
			(result) => publish([result]),
			(row) => newest.length < limit || compareSearchSessions(row, newest[newest.length - 1].session) < 0,
		);
		if (signal.aborted) return;
		emit({
			requestId,
			done: true,
			limited: newest.length >= limit,
			skipped,
		});
	},
});
