import { readdir } from "node:fs/promises";
import { dirname, join, toNamespacedPath } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { HistoryEntry, PromptAttachmentRef, SessionHistoryInfo } from "@pi-square/runtime-core";
import { type ConversationDocument, iterateConversationHistory } from "@pi-square/runtime-core/conversation";
import { committedOperation } from "../admission.js";
import { type DurableForkDirectory, verifyForks } from "../fork.js";
import { operationReference } from "../operation.js";
import { type ProjectionPage, restoreProjection, submissions } from "../projection.js";
import { registeredOperations } from "../verify-batch.js";
import {
	type CopyOptions,
	checkBranchPath,
	checkBranchRoute,
	FamilyBusyError,
	familyKey,
	familyPath,
	isPendingFamily,
	OfflineCapacityError,
	OwnershipConflictError,
	pathIdentity,
	prepareDurableDirectory,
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
	/** 仅由可信组合根提供；不从历史查询参数接受跨分支授权。 */
	readonly forks?: ForkResolver;
}
export interface BoundDurableSessionInfo extends DurableSessionInfo {
	bound: boolean;
}

export function captureBinding(binding: DurableOfflineBinding) {
	const { cwd, agentId, revision } = binding ?? {};
	if (![cwd, agentId, revision].every((value) => typeof value === "string" && value.trim()))
		throw new Error("Invalid Durable offline binding");
	return { cwd, agentId, revision, forks: binding.forks };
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

async function verifiedDirectory(
	verified: Awaited<ReturnType<typeof verifyForks>>,
	physicalPath: string,
	detached = false,
) {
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
	// 灾备副本不参与路由；原路径仅为核验分支授权的逻辑键，不能在失联的原根探测文件。
	for (const { path } of routes) {
		if (detached) checkBranchRoute(root, path);
		else await checkBranchPath(root, path);
	}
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

async function readOwnership(
	copy: string,
	physicalPath: string,
	contextDelivery: boolean,
	binding?: DurableOfflineBinding,
) {
	return inspectSnapshot(copy, physicalPath, { binding, ownershipOnly: true, contextDelivery });
}

/** 先在静止副本确认路由，再允许宿主获取绑定和以可写模式打开原存储。 */
export async function verifySessionRoute(
	copy: string,
	physicalPath: string,
	sessionId: string,
	path: string,
	contextDelivery: boolean,
) {
	const sessions = await readOwnership(copy, physicalPath, contextDelivery);
	if (!sessions.some((row) => row.id === sessionId && row.path === path))
		throw new Error("Missing Durable fork or session");
}

export function sessionPreview() {
	let firstMessage: string | undefined;
	let lastMessagePreview: string | undefined;
	let latest = 0;
	return {
		add(page: ConversationDocument) {
			for (const { row } of iterateConversationHistory(page)) {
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

type PreviewFilter = (rootId: string) => boolean;
class PreviewFilterError extends Error {}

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
		contextDelivery,
		selection,
		archive,
		binding,
		ownershipOnly,
		previewRoots,
	}: {
		signal?: AbortSignal;
		contextDelivery: boolean;
		selection?: Selection;
		archive?: { detached?: true; collect?(id: string, page: ConversationDocument): void };
		binding?: DurableOfflineBinding;
		ownershipOnly?: boolean;
		previewRoots?: PreviewFilter;
	},
) {
	const storage = await openNodeSqliteStorage(toNamespacedPath(copy));
	let harness: Harness | undefined;
	try {
		const verified = await verifyForks(storage);
		const root = verified.source;
		if (!!root?.contextDelivery !== contextDelivery) throw new Error("Durable context format mismatch");
		// 归属检查与正文投影必须在同一份静止副本上。不得先生成预览再按主体裁剪。
		const bound =
			!binding ||
			(root?.cwd === binding.cwd && root.agentId === binding.agentId && root.revision === binding.revision);
		// 目录仍要核验被排除的物理族，不能把未授权当成不存在；但不得为其打开 Harness 投影消息。
		const source = await verifiedDirectory(verified, physicalPath, archive?.detached);
		if (archive) {
			if (!binding || !bound) throw new Error("Durable archive binding mismatch");
			for (const member of source.sessions) {
				if (member.id === ROOT_CONVERSATION_ID) continue;
				const route = binding.forks?.resolve(member.sessionId, member.path);
				if (route?.familyId !== source.sessionId || route.familyPath !== physicalPath)
					throw new Error("Durable archive branch binding mismatch");
			}
		}
		if (ownershipOnly || !bound || (previewRoots && !previewRoots(source.sessionId))) {
			const rows = directoryRows(source, physicalPath);
			if (selection && !bound) throw new Error("Durable binding mismatch");
			return binding ? rows.map((row) => ({ ...row, bound })) : rows;
		}
		harness = await Harness.open(
			storage,
			{ models: createModels(), registry: createRegistry(), readOnly: true },
			ctx,
		);
		const branches: DurableSessionInfo[] = [];
		const owners = previewRoots ? directoryRows(source, physicalPath) : undefined;
		const sessions: DurableSessionInfo[] = [];
		const family = { familyId: source.sessionId, familyPath: physicalPath, ...(binding && { bound }) };
		for (const [index, { sessionId, path, id, at }] of source.sessions.entries()) {
			signal?.throwIfAborted();
			if (selection && (sessionId !== selection.id || path !== selection.path)) continue;
			if (owners && id !== ROOT_CONVERSATION_ID) {
				const route = binding?.forks?.resolve(sessionId, path);
				if (route?.familyId !== source.sessionId || route.familyPath !== physicalPath) {
					branches.push(owners[index]);
					continue;
				}
			}
			const conversation = await harness.conversation(id, ctx);
			if (!conversation) throw new Error("Missing Durable conversation");
			const records = await submissions(storage, id, at);
			const preview = sessionPreview();
			const receive: ProjectionPage = (page) => {
				signal?.throwIfAborted();
				if (selection) return selection.onPage(page);
				archive?.collect?.(sessionId, page);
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
	previewRoots?: PreviewFilter,
) {
	const { signal, ownershipOnly, maxBytes, onUnavailable } = options;
	let items: DurableSessionInfo[];
	let degraded = false;
	try {
		if (await isPendingFamily(path, key)) return [];
		if (!ownershipOnly) {
			try {
				return await readFamily(root, key, options, (copy, _, contextDelivery) =>
					inspectSnapshot(copy, path, { signal, binding, previewRoots, contextDelivery }),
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
			(copy, _, contextDelivery) => readOwnership(copy, path, contextDelivery, binding),
		);
	} catch (error) {
		signal?.throwIfAborted();
		if (!onUnavailable || error instanceof OwnershipConflictError || error instanceof PreviewFilterError) throw error;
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
	options: DurableOfflineOptions & { previewRootIds?: readonly string[] | PreviewFilter } = {},
): Promise<BoundDurableSessionInfo[]> {
	const ids = options.previewRootIds;
	let filter: PreviewFilter | undefined;
	if (typeof ids === "function") {
		// 只在当前静止副本核验 owner 后允许同步筛选。策略异常不是存储损坏，不能逐族吞掉。
		filter = (id) => {
			try {
				return ids(id) === true;
			} catch (cause) {
				throw new PreviewFilterError("Durable preview selection failed", { cause });
			}
		};
	} else if (ids !== undefined) {
		if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string" || !id.trim()))
			throw new Error("Invalid Durable preview selection");
		const roots = new Set(ids);
		filter = (id) => roots.has(id);
	}
	const rows = await listSessions(directory, options, captureBinding(binding), filter);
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
	previewRoots?: PreviewFilter,
): Promise<DurableSessionInfo[]> {
	options.signal?.throwIfAborted();
	if (!directory.trim()) throw new Error("Invalid Durable directory");
	if (options.maxBytes !== undefined && (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 0))
		throw new Error("Invalid Durable offline capacity");
	const root = directory;
	await prepareDurableDirectory(root, false);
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

function historyRoute(directory: string, id: string, path: string, forks?: ForkResolver) {
	const branch = forks?.resolve(id, path);
	if (branch && (branch.familyId === id || branch.familyPath === path)) throw new Error("Missing Durable fork");
	const key = familyKey(branch?.familyId ?? id);
	const physicalPath = familyPath(directory, key);
	if (physicalPath !== (branch?.familyPath ?? path)) throw new Error("Unowned Durable session path");
	return { key, physicalPath, branch };
}

/** 只报告 Pi 尚未提交的操作引用。没有 Host 租约，不能据此推断外部操作是否成功或可重试。 */
export async function readBoundDurablePendingOperations(
	directory: string,
	sessionId: string,
	path: string,
	binding: DurableOfflineBinding & { readonly subject: string },
	options: CopyOptions = {},
) {
	const { cwd, agentId, revision, forks } = captureBinding(binding);
	const { subject } = binding;
	if (!subject?.trim()) throw new Error("Missing Durable operation subject");
	const { key, physicalPath, branch } = historyRoute(directory, sessionId, path, forks);
	return readFamily(directory, key, options, async (copy, _, contextDelivery) => {
		const storage = await openNodeSqliteStorage(toNamespacedPath(copy));
		try {
			const verified = await verifyForks(storage, sessionId, branch ? path : undefined);
			const source = await verifiedDirectory(verified, physicalPath);
			if (
				source.cwd !== cwd ||
				source.agentId !== agentId ||
				verified.source?.revision !== revision ||
				!!verified.source.contextDelivery !== contextDelivery ||
				source.sessionId !== (branch?.familyId ?? sessionId) ||
				!source.sessions.some(
					(row) => row.sessionId === sessionId && row.path === path && row.id === verified.selected,
				)
			)
				throw new Error("Durable binding mismatch");
			const reader: Parameters<typeof committedOperation>[0] = {
				task: (id) => storage.task(id, ctx),
				entry: async (id) => (await storage.entry(id, ctx))?.entry,
			};
			const references: string[] = [];
			let count = 0;
			for (const op of await registeredOperations(storage, verified.selected)) {
				options.signal?.throwIfAborted();
				if (op.operationId !== operationReference({ sessionId, agentId, revision }, subject, op.taskId, op.callId))
					throw new Error("Unverified Durable operation owner");
				if (await committedOperation(reader, verified.selected, op)) continue;
				count++;
				if (references.length < 8) references.push(op.operationId.slice(0, 12));
			}
			return { count, references };
		} finally {
			await storage.close(ctx);
		}
	});
}

async function readPages(
	directory: string,
	id: string,
	path: string,
	options: DurableHistoryOptions,
	onPage: ProjectionPage,
	binding?: DurableOfflineBinding,
) {
	const { key, physicalPath } = historyRoute(directory, id, path, binding ? binding.forks : options.forks);
	const [selected] = await readFamily(directory, key, options, (copy, _, contextDelivery) =>
		inspectSnapshot(copy, physicalPath, {
			signal: options.signal,
			selection: { id, path, onPage },
			binding,
			contextDelivery,
		}),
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
		(page) => {
			for (const { row } of iterateConversationHistory(page)) history.push(row);
		},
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
	// 读取选项不能自带分支许可；只认绑定端的目录。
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
	const slots: ({ row: HistoryEntry; entryId: string } | DurableHistoryWindow["deferred"][number])[] = [];
	let total = 0;
	const onPage: ProjectionPage = (page) => {
		for (const { source, row } of iterateConversationHistory(page)) {
			if (needle && !visibleText(row).toLowerCase().includes(needle)) continue;
			const index = total++;
			if (!tail && (index < offset || index >= offset + limit)) continue;
			const bytes = Buffer.byteLength(JSON.stringify(row));
			slots[index % limit] =
				!includeLargeEntry && bytes > 256 * 1024
					? { offset: index, entryId: source.id, bytes }
					: { row, entryId: source.id };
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
			if (item.row.type === "message" && item.row.attachments) attachments[item.entryId] = item.row.attachments;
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
