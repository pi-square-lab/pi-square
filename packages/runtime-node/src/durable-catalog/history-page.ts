import { createHmac, randomBytes } from "node:crypto";
import type { HistoryEntry } from "@pi-square/runtime-core";
import type { DurableCatalogRow } from "./index.js";

export type DurableHistoryWindowRequest =
	| { tail: true; limit: number }
	| { offset: number; limit: number; revision: number };

export interface DurableHistoryWindowResult {
	readonly entries: readonly HistoryEntry[];
	readonly deferred: readonly { offset: number; entryId: string; bytes: number }[];
	readonly revision: number;
	readonly total: number;
}

export interface DurableHistoryPage {
	readonly entries: readonly HistoryEntry[];
	readonly revision: number;
	readonly total: number;
	/** 仅供同一目录再次查权后向前翻页；缺省表示已到开头。 */
	readonly before?: string;
}

export function fitsHistoryPage(entries: readonly unknown[]) {
	let bytes = 0;
	for (const entry of entries) {
		const size = Buffer.byteLength(JSON.stringify(entry));
		bytes += size;
		if (size > 256 * 1024 || bytes > 3 * 1024 * 1024) return false;
	}
	return true;
}

/** 游标不持有正文或授权，不建立长期游标表。目录重建或同组重开后不得沿用旧位置。 */
export function createHistoryPager() {
	const key = randomBytes(32);
	return async function page(
		row: Pick<DurableCatalogRow, "id" | "path" | "familyId" | "familyPath">,
		generation: number,
		lease: string | undefined,
		limit: number,
		before: string | undefined,
		read: (request: DurableHistoryWindowRequest) => Promise<DurableHistoryWindowResult>,
	): Promise<DurableHistoryPage> {
		function cursor(revision: number, total: number, end: number) {
			const scope = [row.id, row.path, row.familyId, row.familyPath, generation, lease, revision, total, end];
			const tag = createHmac("sha256", key).update(JSON.stringify(scope)).digest("base64url");
			return `${revision}.${total}.${end}.${tag}`;
		}
		let request: DurableHistoryWindowRequest = { tail: true, limit };
		let expectedTotal: number | undefined;
		if (before !== undefined) {
			if (typeof before !== "string" || before.length > 96) throw new Error("Invalid Durable history cursor");
			const [revision, total, end] = before.split(".", 3).map(Number);
			if (before !== cursor(revision, total, end)) throw new Error("Stale Durable history cursor");
			expectedTotal = total;
			const offset = Math.max(0, end - limit);
			request = { revision, offset, limit: end - offset };
		}
		const { entries, deferred, revision, total } = await read({ ...request });
		if (
			!Number.isSafeInteger(total) ||
			total < 0 ||
			!Number.isSafeInteger(revision) ||
			revision < 0 ||
			("offset" in request && (total !== expectedTotal || revision !== request.revision)) ||
			!Array.isArray(deferred) ||
			deferred.length ||
			!Array.isArray(entries) ||
			entries.length !== Math.min(request.limit, total) ||
			!fitsHistoryPage(entries)
		)
			throw new Error("Incomplete or stale Durable history page");
		const start = "offset" in request ? request.offset : total - entries.length;
		// 活动文档会复用不可变前缀；调用方只能拿到本页的独立快照。
		return {
			entries: structuredClone(entries),
			revision,
			total,
			...(start > 0 && { before: cursor(revision, total, start) }),
		};
	};
}
