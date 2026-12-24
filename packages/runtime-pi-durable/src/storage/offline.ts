import { readdir, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { HistoryEntry, PromptAttachmentRef, SessionHistoryInfo } from "@tengen/runtime-core";
import {
	type ConversationDocument,
	projectConversationDocumentHistory,
	selectConversationDocumentEntries,
} from "@tengen/runtime-core/conversation";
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

export interface DurableOfflineBinding {
	readonly cwd: string;
	readonly agentId: string;
	/** 可信主体和端点的绑定修订，并非文档的数字 revision。 */
	readonly revision: string;
}
export interface BoundDurableSessionInfo extends DurableSessionInfo {
	bound: boolean;
}

function captureBinding(binding: DurableOfflineBinding) {
	const { cwd, agentId, revision } = binding ?? {};
	if (![cwd, agentId, revision].every((value) => typeof value === "string" && value.trim()))
		throw new Error("Invalid Durable offline binding");
	return { cwd, agentId, revision };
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
	return directoryRows(await verifiedDirectory(verified, physicalPath), physicalPath);
}

function directoryRows(
	source: Awaited<ReturnType<typeof verifiedDirectory>>,
	physicalPath: string,
): DurableSessionInfo[] {
	const { sessions, sessionId: familyId, agentId, cwd } = source;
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

async function readOwnership(copy: string, physicalPath: string, binding?: DurableOfflineBinding) {
	return inspectSnapshot(copy, physicalPath, { binding, ownershipOnly: true });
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
export async function inspectSnapshot(
	copy: string,
	physicalPath: string,
	{
		signal,
		selection,
		binding,
		ownershipOnly,
		previewRoots,
	}: {
		signal?: AbortSignal;
		selection?: Selection;
		binding?: DurableOfflineBinding;
		ownershipOnly?: boolean;
		previewRoots?: ReadonlySet<string>;
	} = {},
) {
	const storage = await openNodeSqliteStorage(copy);
	let harness: Harness | undefined;
	try {
		const verified = await verifyForks(storage);
		const root = verified.source;
		// 归属检查与正文投影必须在同一份静止副本上。不得先生成预览再按主体裁剪。
		const bound =
			!binding ||
			(root?.cwd === binding.cwd && root.agentId === binding.agentId && root.revision === binding.revision);
		// 目录仍要核验被排除的物理族，不能把未授权当成不存在；但不得为其打开 Harness 投影消息。
		const source = await verifiedDirectory(verified, physicalPath);
		if (ownershipOnly || !bound || (previewRoots && !previewRoots.has(source.sessionId))) {
			const rows = directoryRows(source, physicalPath);
			if (selection && !bound) throw new Error("Durable binding mismatch");
			return binding ? rows.map((row) => ({ ...row, bound })) : rows;
		}
		harness = await Harness.open(
			storage,
			{ models: createModels(), registry: createRegistry(), readOnly: true },
			ctx,
		);
		const branches = previewRoots ? directoryRows(source, physicalPath).slice(1) : [];
		const sessions: DurableSessionInfo[] = [];
		const family = { familyId: source.sessionId, familyPath: physicalPath, ...(binding && { bound }) };
		for (const { sessionId, path, id, at } of source.sessions) {
			signal?.throwIfAborted();
			if (selection && (sessionId !== selection.id || path !== selection.path)) continue;
			if (previewRoots && id !== ROOT_CONVERSATION_ID) continue;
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
		return branches.length ? [...sessions, ...branches.map((row) => ({ ...row, bound }))] : sessions;
	} finally {
		await (harness ?? storage).close(ctx);
	}
}

export function byLatest(a: DurableSessionInfo, b: DurableSessionInfo) {
	return b.modifiedAt - a.modifiedAt || a.id.localeCompare(b.id);
}

async function listFamily(
	root: string,
	key: string,
	path: string,
	options: DurableOfflineOptions,
	binding?: DurableOfflineBinding,
	previewRoots?: ReadonlySet<string>,
) {
	const { signal, ownershipOnly, maxBytes, onUnavailable } = options;
	let items: DurableSessionInfo[];
	let degraded = false;
	try {
		if (await isPendingFamily(path, key)) return [];
		if (!ownershipOnly) {
			try {
				return await readFamily(root, key, options, (copy) =>
					inspectSnapshot(copy, path, { signal, binding, previewRoots }),
				);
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
			(copy) => readOwnership(copy, path, binding),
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

export async function listBoundDurableSessions(
	directory: string,
	binding: DurableOfflineBinding,
	options: DurableOfflineOptions & { previewRootIds?: readonly string[] } = {},
): Promise<BoundDurableSessionInfo[]> {
	const ids = options.previewRootIds;
	if (ids !== undefined && (!Array.isArray(ids) || ids.some((id) => typeof id !== "string" || !id.trim())))
		throw new Error("Invalid Durable preview selection");
	const rows = await listSessions(
		directory,
		options,
		captureBinding(binding),
		ids === undefined ? undefined : new Set(ids),
	);
	return rows.map((row) => {
		if (!("bound" in row) || typeof row.bound !== "boolean") throw new Error("Missing Durable binding status");
		return { ...row, bound: row.bound };
	});
}

export function listDurableSessions(
	directory: string,
	options: DurableOfflineOptions = {},
): Promise<DurableSessionInfo[]> {
	return listSessions(directory, options);
}

async function listSessions(
	directory: string,
	options: DurableOfflineOptions,
	binding?: DurableOfflineBinding,
	previewRoots?: ReadonlySet<string>,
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
		const items = await listFamily(root, key, path, options, binding, previewRoots);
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
	binding?: DurableOfflineBinding,
) {
	const branch = options.forks?.resolve(id, path);
	if (branch && (branch.familyId === id || branch.familyPath === path)) throw new Error("Missing Durable fork");
	const key = familyKey(branch?.familyId ?? id);
	const physicalPath = familyPath(directory, key);
	if (physicalPath !== (branch?.familyPath ?? path)) throw new Error("Unowned Durable session path");
	const [selected] = await readFamily(directory, key, options, (copy) =>
		inspectSnapshot(copy, physicalPath, { signal: options.signal, selection: { id, path, onPage }, binding }),
	);
	if (options.revision !== undefined && options.revision !== selected.revision)
		throw new Error("Stale Durable history revision");
	return selected.revision;
}

export async function readBoundDurableHistory(
	directory: string,
	sessionId: string,
	path: string,
	binding: DurableOfflineBinding,
): Promise<HistoryEntry[]> {
	return fullHistory(directory, sessionId, path, undefined, captureBinding(binding));
}

export function readDurableHistory(
	directory: string,
	sessionId: string,
	path: string,
	forks?: ForkResolver,
): Promise<HistoryEntry[]> {
	return fullHistory(directory, sessionId, path, forks);
}

async function fullHistory(
	directory: string,
	sessionId: string,
	path: string,
	forks?: ForkResolver,
	binding?: DurableOfflineBinding,
): Promise<HistoryEntry[]> {
	const history: HistoryEntry[] = [];
	await readPages(
		directory,
		sessionId,
		path,
		{ forks },
		(page) => history.push(...projectConversationDocumentHistory(page)),
		binding,
	);
	return history;
}

export async function readBoundDurableHistoryWindow(
	directory: string,
	sessionId: string,
	path: string,
	binding: DurableOfflineBinding,
	options: Omit<DurableHistoryOptions, "forks"> & { tail?: true } = {},
): Promise<DurableHistoryWindow> {
	const owner = captureBinding(binding);
	// 绑定只授权物理根。即使调用方传入带额外字段的选项，也不能借用分支解析器。
	if ("forks" in options) throw new Error("Bound Durable history does not support forks");
	return historyWindow(directory, sessionId, path, { ...options, forks: undefined }, owner);
}

export function readDurableHistoryWindow(
	directory: string,
	sessionId: string,
	path: string,
	options: DurableHistoryOptions = {},
): Promise<DurableHistoryWindow> {
	return historyWindow(directory, sessionId, path, options);
}

async function historyWindow(
	directory: string,
	sessionId: string,
	path: string,
	options: DurableHistoryOptions & { tail?: true },
	binding?: DurableOfflineBinding,
): Promise<DurableHistoryWindow> {
	const { tail, offset = 0, limit = 40, includeLargeEntry, query = "" } = options;
	if (
		(tail !== undefined &&
			(!binding ||
				tail !== true ||
				options.offset !== undefined ||
				options.query !== undefined ||
				includeLargeEntry !== undefined)) ||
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
	// 大行占用一个位置但只保留占位信息；覆盖旧槽位时同时释放对应的正文和附件。
	const slots: (
		| { row: HistoryEntry; entryId: string; refs?: readonly PromptAttachmentRef[] }
		| DurableHistoryWindow["deferred"][number]
	)[] = [];
	let total = 0;
	const onPage: ProjectionPage = (page) => {
		// 树中的兄弟选项需要整个文档，计时等没有 entryId 的自定义行则须保留原条目定位。
		const messages = new Map(
			projectConversationDocumentHistory(page).flatMap((row) =>
				row.type === "message" ? [[row.entryId, row] as const] : [],
			),
		);
		for (const source of selectConversationDocumentEntries(page)) {
			const message = messages.get(source.id);
			const rows = message
				? [message]
				: projectConversationDocumentHistory({ ...page, entries: [source], activeLeafId: source.id });
			for (const row of rows) {
				if (needle && !visibleText(row).toLowerCase().includes(needle)) continue;
				const index = total++;
				if (!tail && (index < offset || index >= offset + limit)) continue;
				const refs = source.type === "message" && source.kind === "user" ? source.attachments : undefined;
				const bytes = Buffer.byteLength(JSON.stringify({ row, refs }));
				slots[index % limit] =
					!includeLargeEntry && bytes > 256 * 1024
						? { offset: index, entryId: source.id, bytes }
						: { row, entryId: source.id, refs };
			}
		}
	};
	const revision = await readPages(directory, sessionId, path, options, onPage, binding);
	const entries: HistoryEntry[] = [];
	const attachments: DurableHistoryWindow["attachments"] = {};
	const deferred: DurableHistoryWindow["deferred"] = [];
	const start = tail ? Math.max(0, total - limit) : offset;
	for (let index = start; index < Math.min(total, start + limit); index++) {
		const item = slots[index % limit];
		if ("offset" in item) deferred.push(item);
		else {
			entries.push(item.row);
			if (item.refs) attachments[item.entryId] = item.refs;
		}
	}
	return {
		entries,
		attachments,
		deferred,
		revision,
		total,
		...(!tail && offset + limit < total && { nextOffset: offset + limit }),
	};
}
