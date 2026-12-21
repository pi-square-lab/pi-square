import { readdir, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { HistoryEntry, PromptAttachmentRef, SessionHistoryInfo } from "@tengen/runtime-core";
import { type ConversationDocument, projectConversationDocumentHistory } from "@tengen/runtime-core/conversation";
import { type DurableForkDirectory, verifyForks } from "../fork.js";
import { type ProjectionPage, submissions } from "../projection.js";
import { restoreProjection } from "../recovery.js";
import {
	type CopyOptions,
	checkBranchPath,
	FamilyBusyError,
	familyKey,
	familyPath,
	isPendingFamily,
	OfflineCapacityError,
	OwnershipConflictError,
	pathIdentity,
	readFamily,
} from "./lease.js";

export interface DurableSessionInfo extends SessionHistoryInfo {
	familyId: string;
	familyPath: string;
	conversationId: number;
	revision: number;
}

export interface DurableOfflineOptions extends CopyOptions {
	/** 控制端应另向持有排他的 Worker 获取整个活动族的快照。 */
	activeFamilyPaths?: readonly string[];
	/** 仅解析归属，不为路由投影消息；revision 占位值 0 不用于预览。 */
	ownershipOnly?: boolean;
	/** 仅供逐族降级的目录。没有可信摘要的族不能被视为不存在或可写。 */
	onUnavailable?: (row: { familyPath: string; reason: "capacity" | "invalid" | "busy" }) => void;
}

type ForkResolver = Pick<DurableForkDirectory, "resolve">;

export interface DurableHistoryOptions extends CopyOptions {
	forks?: ForkResolver;
	offset?: number;
	limit?: number;
	query?: string;
	revision?: number;
	/** 超大行仅允许单独、按原修订取回。 */
	includeLargeEntry?: boolean;
}

export interface DurableHistoryWindow {
	entries: HistoryEntry[];
	attachments: Record<string, readonly PromptAttachmentRef[]>;
	deferred: { offset: number; entryId: string; bytes: number }[];
	revision: number;
	total: number;
	nextOffset?: number;
}

function visibleText(row: HistoryEntry) {
	if (row.type === "compaction") return row.summary;
	if (row.type !== "message") return "";
	const content = row.message.content;
	return typeof content === "string"
		? content
		: content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
}

async function verifiedDirectory(verified: Awaited<ReturnType<typeof verifyForks>>, physicalPath: string) {
	const { source, routes } = verified;
	const root = dirname(dirname(physicalPath));
	if (
		!source ||
		typeof source.sessionId !== "string" ||
		familyPath(root, familyKey(source.sessionId)) !== physicalPath ||
		typeof source.agentId !== "string" ||
		!source.agentId.trim() ||
		typeof source.cwd !== "string" ||
		!source.cwd.trim() ||
		typeof source.createdAt !== "number" ||
		!Number.isSafeInteger(source.createdAt) ||
		source.createdAt <= 0 ||
		typeof source.revision !== "string" ||
		!source.revision.trim()
	)
		throw new Error("Unowned Durable session");
	for (const { path } of routes) await checkBranchPath(root, path);
	const primary = {
		sessionId: source.sessionId,
		path: physicalPath,
		id: ROOT_CONVERSATION_ID,
		at: undefined,
		createdAt: source.createdAt,
	};
	return { sessionId: source.sessionId, cwd: source.cwd, agentId: source.agentId, sessions: [primary, ...routes] };
}

export async function ownershipRows(
	verified: Awaited<ReturnType<typeof verifyForks>>,
	physicalPath: string,
): Promise<DurableSessionInfo[]> {
	const { sessions, sessionId: familyId, agentId, cwd } = await verifiedDirectory(verified, physicalPath);
	return sessions.map(({ sessionId, path, id, createdAt, at }) => ({
		id: sessionId,
		path,
		familyId,
		familyPath: physicalPath,
		conversationId: id,
		createdAt,
		modifiedAt: createdAt,
		agentId,
		cwd,
		revision: 0,
		firstMessage: "",
		...(at !== undefined && { parentSessionPath: physicalPath }),
	}));
}

async function readOwnership(copy: string, physicalPath: string): Promise<DurableSessionInfo[]> {
	const storage = await openNodeSqliteStorage(copy);
	try {
		return await ownershipRows(await verifyForks(storage), physicalPath);
	} finally {
		await storage.close(ctx);
	}
}

/** 先在静止副本确认路由，再允许宿主获取绑定和以可写模式打开原存储。 */
export async function verifySessionRoute(copy: string, physicalPath: string, sessionId: string, path: string) {
	const sessions = await readOwnership(copy, physicalPath);
	if (!sessions.some((row) => row.id === sessionId && row.path === path))
		throw new Error("Missing Durable fork or session");
}

export function sessionPreview() {
	let firstMessage: string | undefined;
	let lastMessagePreview: string | undefined;
	let latest = 0;
	return {
		add(page: ConversationDocument) {
			for (const row of projectConversationDocumentHistory(page)) {
				if (row.type !== "message" || row.message.role === "toolResult") continue;
				const text = visibleText(row).trim().slice(0, 120);
				if (row.message.role === "user") firstMessage ??= text;
				if (text) lastMessagePreview = text;
				latest = Math.max(latest, row.message.timestamp);
			}
		},
		finish(document: ConversationDocument) {
			const { createdAt } = document.identity;
			if (!Number.isSafeInteger(createdAt) || createdAt <= 0 || !Number.isFinite(latest))
				throw new Error("Invalid Durable session timestamp");
			return {
				revision: document.revision,
				modifiedAt: Math.max(createdAt, latest),
				name: document.name,
				firstMessage: firstMessage ?? "",
				lastMessagePreview,
			};
		},
	};
}

interface Selection {
	id: string;
	path: string;
	onPage: ProjectionPage;
}

/** 仅接受已完成 SQLite 一致备份的副本。绝不向 Harness 提供执行绑定。 */
export async function inspectSnapshot(copy: string, physicalPath: string, signal?: AbortSignal, selection?: Selection) {
	const storage = await openNodeSqliteStorage(copy);
	let harness: Harness | undefined;
	try {
		harness = await Harness.open(
			storage,
			{ models: createModels(), registry: createRegistry(), readOnly: true },
			ctx,
		);
		const source = await verifiedDirectory(await verifyForks(storage), physicalPath);
		const sessions: DurableSessionInfo[] = [];
		const family = { familyId: source.sessionId, familyPath: physicalPath };
		for (const { sessionId, path, id, at } of source.sessions) {
			signal?.throwIfAborted();
			if (selection && (sessionId !== selection.id || path !== selection.path)) continue;
			const conversation = await harness.conversation(id, ctx);
			if (!conversation) throw new Error("Missing Durable conversation");
			const records = await submissions(storage, id, at);
			const preview = sessionPreview();
			const receive: ProjectionPage = (page) => {
				signal?.throwIfAborted();
				if (selection) return selection.onPage(page);
				preview.add(page);
			};
			const { document } = await restoreProjection(
				harness,
				conversation,
				records,
				sessionId,
				undefined,
				undefined,
				receive,
			);
			sessions.push({
				...family,
				id: sessionId,
				path,
				conversationId: id,
				cwd: source.cwd,
				agentId: source.agentId,
				createdAt: document.identity.createdAt,
				...preview.finish(document),
				...(at !== undefined && { parentSessionPath: physicalPath }),
			});
		}
		if (selection && sessions.length !== 1) throw new Error("Missing Durable fork or session");
		return sessions;
	} finally {
		await (harness ?? storage).close(ctx);
	}
}

export function byLatest(a: DurableSessionInfo, b: DurableSessionInfo) {
	return b.modifiedAt - a.modifiedAt || a.id.localeCompare(b.id);
}

async function listFamily(root: string, key: string, path: string, options: DurableOfflineOptions) {
	const { signal, ownershipOnly, maxBytes, onUnavailable } = options;
	let items: DurableSessionInfo[];
	let degraded = false;
	try {
		if (await isPendingFamily(path, key)) return [];
		if (!ownershipOnly) {
			try {
				return await readFamily(root, key, options, (copy) => inspectSnapshot(copy, path, signal));
			} catch (error) {
				if (!onUnavailable || !(error instanceof OfflineCapacityError)) throw error;
				// 预览额度不足时重新取得排他，按重开时的实际空间判断，仅核实身份，不投影正文。
				degraded = true;
			}
		}
		items = await readFamily(
			root,
			key,
			{ signal, maxBytes: degraded ? Number.MAX_SAFE_INTEGER : (maxBytes ?? Number.MAX_SAFE_INTEGER) },
			(copy) => readOwnership(copy, path),
		);
	} catch (error) {
		signal?.throwIfAborted();
		if (!onUnavailable || error instanceof OwnershipConflictError) throw error;
		const reason =
			error instanceof FamilyBusyError ? "busy" : error instanceof OfflineCapacityError ? "capacity" : "invalid";
		onUnavailable({ familyPath: path, reason });
		return [];
	}
	if (degraded) onUnavailable?.({ familyPath: path, reason: "capacity" });
	return items;
}

export async function listDurableSessions(
	directory: string,
	options: DurableOfflineOptions = {},
): Promise<DurableSessionInfo[]> {
	options.signal?.throwIfAborted();
	if (!directory.trim()) throw new Error("Invalid Durable directory");
	if (options.maxBytes !== undefined && (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 0))
		throw new Error("Invalid Durable offline capacity");
	const root = resolve(directory);
	try {
		if ((await realpath(root)) !== root) throw new Error("Durable directory alias rejected");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	const sessions: DurableSessionInfo[] = [];
	const ids = new Set<string>();
	const paths = new Set<string>();
	for (const name of await readdir(root)) {
		options.signal?.throwIfAborted();
		if (!/\.pi$/i.test(name)) continue;
		if (!/^[a-f0-9]{64}\.pi$/.test(name)) {
			if (!options.onUnavailable) throw new Error("Invalid Durable family directory");
			options.onUnavailable({ familyPath: join(root, name, "session.sqlite"), reason: "invalid" });
			continue;
		}
		const key = name.slice(0, -3);
		const path = familyPath(root, key);
		if (options.activeFamilyPaths?.includes(path)) continue;
		const items = await listFamily(root, key, path, options);
		for (const item of items) {
			const canonical = pathIdentity(item.path);
			if (ids.has(item.id) || paths.has(canonical)) throw new Error("Conflicting Durable session ownership");
			ids.add(item.id);
			paths.add(canonical);
			sessions.push(item);
		}
	}
	options.signal?.throwIfAborted();
	return sessions.sort(byLatest);
}

async function readPages(
	directory: string,
	id: string,
	path: string,
	options: DurableHistoryOptions,
	onPage: ProjectionPage,
) {
	const branch = options.forks?.resolve(id, path);
	if (branch && (branch.familyId === id || branch.familyPath === path)) throw new Error("Missing Durable fork");
	const key = familyKey(branch?.familyId ?? id);
	const physicalPath = familyPath(directory, key);
	if (physicalPath !== (branch?.familyPath ?? path)) throw new Error("Unowned Durable session path");
	const [selected] = await readFamily(directory, key, options, (copy) =>
		inspectSnapshot(copy, physicalPath, options.signal, { id, path, onPage }),
	);
	if (options.revision !== undefined && options.revision !== selected.revision)
		throw new Error("Stale Durable history revision");
	return selected.revision;
}

export async function readDurableHistory(
	directory: string,
	sessionId: string,
	path: string,
	forks?: ForkResolver,
): Promise<HistoryEntry[]> {
	const history: HistoryEntry[] = [];
	await readPages(directory, sessionId, path, { forks }, (page) =>
		history.push(...projectConversationDocumentHistory(page)),
	);
	return history;
}

export async function readDurableHistoryWindow(
	directory: string,
	sessionId: string,
	path: string,
	options: DurableHistoryOptions = {},
): Promise<DurableHistoryWindow> {
	const { offset = 0, limit = 40, includeLargeEntry, query = "" } = options;
	if (
		!Number.isSafeInteger(offset) ||
		offset < 0 ||
		!Number.isSafeInteger(limit) ||
		limit < 1 ||
		limit > 128 ||
		typeof query !== "string" ||
		query.length > 1024 ||
		(includeLargeEntry && (limit !== 1 || options.revision === undefined))
	)
		throw new Error("Invalid Durable history window");
	const needle = query.trim().toLowerCase();
	const entries: HistoryEntry[] = [];
	const attachments: DurableHistoryWindow["attachments"] = {};
	const deferred: DurableHistoryWindow["deferred"] = [];
	let total = 0;
	const revision = await readPages(directory, sessionId, path, options, (page) => {
		for (const row of projectConversationDocumentHistory(page)) {
			if (needle && !visibleText(row).toLowerCase().includes(needle)) continue;
			const index = total++;
			if (index < offset || index >= offset + limit) continue;
			if (!("entryId" in row) || !row.entryId) throw new Error("Missing Durable history identity");
			const source = page.entries.find((entry) => entry.id === row.entryId);
			const refs = source?.type === "message" && source.kind === "user" ? source.attachments : undefined;
			const bytes = Buffer.byteLength(JSON.stringify({ row, refs }));
			if (!includeLargeEntry && bytes > 256 * 1024) {
				deferred.push({ offset: index, entryId: row.entryId, bytes });
				continue;
			}
			entries.push(row);
			if (refs) attachments[row.entryId] = refs;
		}
	});
	return {
		entries,
		attachments,
		deferred,
		revision,
		total,
		...(offset + limit < total && { nextOffset: offset + limit }),
	};
}
