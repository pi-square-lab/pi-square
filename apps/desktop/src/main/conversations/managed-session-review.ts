import { isAbsolute, resolve } from "node:path";
import type { HistoryEntry, SessionHistoryInfo } from "@pi-square/runtime-core";
import type { DesktopRuntimeHost } from "../agent-runtime/desktop-runtime-host.js";
import { mainT } from "../i18n/index.js";
import { assertSessionMetadataPath } from "./session-directory-protection.js";

export interface SessionReview {
	readonly row: SessionHistoryInfo;
	/** 从尾页向前，页内按历史顺序。游标只交给签发它的读取器。 */
	pages(): AsyncIterable<readonly HistoryEntry[]>;
	check(): void;
	authorize(): Promise<void>;
}

function denied(): never {
	throw new Error(mainT("runtime.managedProjectRejected"));
}

/** 只读查询不登记工作区；修改审阅状态或还原文件还要求原项目仍可写。 */
export async function withSessionReview<T>(
	path: string,
	mode: "read" | "write",
	consume: (review: SessionReview) => Promise<T>,
): Promise<T> {
	assertSessionMetadataPath(path);
	if (!isAbsolute(path) || path !== resolve(path)) denied();
	// 删除快照和设备通知同样会装载本模块，不能为这些操作提前初始化会话及插件组合根。
	const [{ getSharedRuntime }, { getDesktopConversationService }] = await Promise.all([
		import("../runtime.js"),
		import("./desktop-conversation-service.js"),
	]);
	const runtime: Partial<
		Pick<DesktopRuntimeHost, "resolveManagedSession" | "managedHistorySignal" | "readDesktopHistoryPage">
	> &
		ReturnType<typeof getSharedRuntime> = getSharedRuntime();
	const conversations = getDesktopConversationService();
	const records = conversations.readOnlyRecordsFor(path);
	if (records && mode === "write") denied();
	const row = records ? await records.lookup(path) : await runtime.resolveManagedSession?.(path);
	if (!row?.id || !row.agentId || row.path !== path || row.bound === false) denied();
	const { id, cwd, agentId } = row;
	const lease = records ? records.signal : runtime.managedHistorySignal?.(id);
	if (!lease) denied();
	let claimed = false;
	const off = conversations.onTeamClaim(path, () => {
		claimed = true;
	});
	const check = () => {
		if (claimed || lease.aborted || records !== conversations.readOnlyRecordsFor(path)) denied();
	};
	const authorize = async () => {
		check();
		const access = await conversations.resolveSearchAccess(cwd, path, id, agentId, records);
		check();
		if (!access?.readHistory || (mode === "write" && !access.resume)) denied();
	};
	async function* pages() {
		let before: string | undefined;
		do {
			check();
			const request = { limit: 128, before };
			const page = records
				? await records.readPage(path, id, request)
				: await runtime.readDesktopHistoryPage?.(path, request);
			if (!page) denied();
			await authorize();
			before = page.before;
			yield page.entries;
		} while (before);
	}
	try {
		await authorize();
		const result = await consume({ row, pages, check, authorize });
		check();
		return result;
	} finally {
		off?.();
	}
}
