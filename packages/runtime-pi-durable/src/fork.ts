import { dirname } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
	type ConversationId,
	type Cursor,
	type EntryId,
	ROOT_CONVERSATION_ID,
	type Storage,
} from "@earendil-works/pi-durable";
import {
	conversationDocumentEntry,
	extractConversationEntryText,
	resolveConversationUserTurnTip,
} from "@pi-square/runtime-core/conversation";
import { controls, inspectInbox, owner } from "./admission.js";
import { isRound } from "./children/contracts.js";
import { historyKind, selectedTurnTip } from "./history-tree.js";
import { hash, object, receiptIdentity } from "./operation.js";
import type { DurableSession } from "./session.js";
import { checkBranchPath, OwnershipConflictError, pathIdentity } from "./storage/lease.js";
import { registeredOperations } from "./verify-batch.js";

/** 公开路径由控制面的可信会话目录解释。它只是路由，不是第二个数据库。 */
export interface DurableForkDirectory {
	allocate(source: { familyId: string; familyPath: string }): { sessionId: string; path: string };
	resolve(sessionId: string, path: string): { familyId: string; familyPath: string } | undefined;
}

// 物理 Entry 不随改树、压缩或面板清除消失。按倒序首行固定水位，不能在可重试事务里等待 Host。
async function verifyAcceptances({ root, binding }: DurableSession) {
	const host = binding.operations;
	const tools = host?.tools.filter((tool) => tool.acceptanceOnly);
	if (!host || !tools?.length) return;
	let tail: EntryId | undefined;
	let cursor: Cursor | undefined;
	do {
		const page = await root.entries({ order: "descending" }, 64, cursor, ctx);
		tail ??= page.items[0]?.id;
		for (const entry of page.items) {
			const message = entry.model?.[0];
			if (message?.role !== "toolResult" || message.isError) continue;
			const tool = tools.find((t) => t.name === message.toolName);
			if (!tool) continue;
			const details = message.details;
			if (
				entry.conversationId !== root.id ||
				!entry.byTaskId ||
				!object(details) ||
				details.status !== "succeeded" ||
				typeof details.digest !== "string" ||
				details.resource !== hash(tool.target)
			)
				throw new Error("Unverified Durable acceptance");
			const key = receiptIdentity(binding, entry.byTaskId, message.toolCallId, tool.target, details.digest);
			if (details.taskId !== key.taskId || details.operationId !== key.operationId || !(await host.isSettled?.(key)))
				throw new Error("Durable operation outcome unconfirmed");
		}
		cursor = page.next;
	} while (cursor);
	return { tail };
}

export async function forkSession(session: DurableSession, entryId: string) {
	const { root, binding, forks } = session;
	session.assertOpen();
	if (!forks || root.id !== ROOT_CONVERSATION_ID) throw new Error("Unsupported isolated Durable operation: fork");
	await session.participants?.flush();
	const checked = await verifyAcceptances(session);
	return root.commit(async (tx) => {
		const tail = await tx.latestEntryId(root.id);
		if (checked && checked.tail !== tail) throw new Error("Durable history changed during fork");
		session.assertOpen();
		const { live, state, inbox } = await inspectInbox(tx, root.id);
		if (
			live.run ||
			session.busy ||
			(binding.children && !binding.children.manual?.settled()) ||
			state.operations?.length ||
			state.barrier ||
			state.compact ||
			state.clearing ||
			state.withdrawing ||
			inbox.items.length
		)
			throw new Error("Durable fork requires idle session");
		const document = session.projection.document;
		const text = extractConversationEntryText(conversationDocumentEntry(document, entryId));
		// 改树后不可在旧物理行截断，否则后续的删除和切支会丢失。子支的首条记录再限制可见前缀。
		const data = state.historyChanged
			? {
					version: 2,
					revision: document.revision,
					type: "fork",
					entryId,
					leafId: selectedTurnTip(document, entryId),
				}
			: undefined;
		const plan = data && session.projection.planHistory(data);
		const at = plan ? tail : linearCut(session, entryId);
		if (at === undefined) throw new Error("Invalid fork entry");
		const source = await tx.doc(owner, root.id);
		const family = { familyId: binding.sessionId, familyPath: session.path };
		const { sessionId, path } = forks.allocate(family);
		const route = forks.resolve(sessionId, path);
		if (
			!sessionId.trim() ||
			sessionId === source.sessionId ||
			!path.trim() ||
			path === session.path ||
			route?.familyId !== family.familyId ||
			route.familyPath !== family.familyPath ||
			source.forks?.some((r) => r.sessionId === sessionId || pathIdentity(r.path) === pathIdentity(path))
		)
			throw new Error("Invalid Durable fork route");
		await checkBranchPath(dirname(dirname(session.path)), path);
		const child = await tx.forkConversation(root.id, at, { ownership: { kind: "ownerless" } });
		const target = await tx.doc(owner, child.id);
		Object.assign(target, {
			sessionId,
			agentId: binding.agentId,
			cwd: binding.cwd,
			revision: binding.revision,
			createdAt: Date.now(),
			defaultModelKey: source.defaultModelKey,
			...(source.historyTree && { historyTree: source.historyTree }),
			...(source.internalInput && { internalInput: source.internalInput }),
			...(source.contextDelivery && { contextDelivery: source.contextDelivery }),
		});
		const branch = await tx.doc(controls, child.id);
		branch.joined = { ...state.joined };
		if (plan) {
			const { head, model, edits } = plan;
			const marker = await tx.appendEntry(child.id, { kind: historyKind, data, head, model, edits });
			target.forkPoint = { marker: marker.id, entryId };
			branch.historyChanged = true;
		}
		source.forks ??= [];
		source.forks.push({ sessionId, path, at, id: child.id });
		return { path, text, branch: { id: sessionId, conversationId: child.id, createdAt: target.createdAt } };
	}, ctx);
}

// 并行结果按原调用顺序投影，投影末项不一定是物理提交水位。
function linearCut(session: DurableSession, entryId: string) {
	const { document } = session.projection;
	const tip = resolveConversationUserTurnTip(document, entryId);
	let at: EntryId | undefined;
	for (const entry of document.entries) {
		const number = session.projection.entryNumber(entry.id);
		if (number === undefined) throw new Error("Invalid fork entry");
		if (at === undefined || number > at) at = number;
		if (entry.id === tip) return at;
	}
}

async function readOwner(storage: Storage, conversationId: ConversationId) {
	const scope = { kind: "conversation" as const, conversationId };
	const descriptor = await storage.findDocument({ scope, kind: owner.definition.kind }, "current", ctx);
	const saved = descriptor && (await storage.document(descriptor.id, "current", ctx));
	if (saved && saved.version !== owner.definition.version) throw new Error("Unsupported Durable owner version");
	if (saved) {
		const key = saved.value.defaultModelKey;
		if (typeof key !== "string" || key.indexOf("/") < 1 || key.endsWith("/"))
			throw new Error("Invalid Durable default model");
		await registeredOperations(storage, conversationId);
	}
	return saved?.value;
}

/** 仅核验由根会话明确登记的 ownerless 分支。Task 所有的子会话另走父子预检。 */
export async function verifyForks(storage: Storage, sessionId?: string, path?: string) {
	const source = await readOwner(storage, ROOT_CONVERSATION_ID);
	if (source?.internalInput !== undefined && source.internalInput !== 1)
		throw new Error("Unsupported Durable internal input version");
	if (source?.contextDelivery !== undefined && source.contextDelivery !== 1)
		throw new Error("Unsupported Durable context delivery version");
	const forks = new Set<ConversationId>();
	const routes: { sessionId: string; path: string; id: ConversationId; at: EntryId; createdAt: number }[] = [];
	let foundRoot = false;
	let selected = ROOT_CONVERSATION_ID;
	let at: EntryId | undefined;
	const tasks = new Set<number>();
	const sessions = new Set([source?.sessionId]);
	const paths = new Set<string>();
	const expected = source?.forks ?? [];
	if (!Array.isArray(expected)) throw new Error("Invalid Durable fork directory");
	// 先查全量登记而不是只找首个匹配；重复认领不能按坏族降级跳过。
	const links = new Map<number, { sessionId: string; path: string; at: number }>();
	for (const link of expected) {
		if (
			!link ||
			typeof link !== "object" ||
			Array.isArray(link) ||
			typeof link.sessionId !== "string" ||
			!link.sessionId.trim() ||
			typeof link.path !== "string" ||
			!link.path.trim() ||
			typeof link.id !== "number" ||
			typeof link.at !== "number"
		)
			throw new Error("Invalid Durable fork directory");
		const canonical = pathIdentity(link.path);
		if (links.has(link.id) || sessions.has(link.sessionId) || paths.has(canonical))
			throw new OwnershipConflictError("Conflicting Durable fork owner");
		sessions.add(link.sessionId);
		paths.add(canonical);
		links.set(link.id, { sessionId: link.sessionId, path: link.path, at: link.at });
	}
	let cursor: Cursor | undefined;
	do {
		const page = await storage.scanConversations({}, 128, cursor, ctx);
		for (const row of page.items) {
			if (row.id === ROOT_CONVERSATION_ID) {
				if (row.parent || row.owner || foundRoot) throw new Error("Unverified Durable conversation root");
				foundRoot = true;
				continue;
			}
			if (row.owner) {
				// 只核实静态归属。是否可恢复和授权由可写路径的 preflightChildren 另行裁决。
				const task = await storage.task(row.owner.taskId, ctx);
				if (
					row.parent ||
					(row.owner.conversationId !== ROOT_CONVERSATION_ID && !links.has(row.owner.conversationId)) ||
					tasks.has(row.owner.taskId) ||
					!task ||
					!isRound(task, row.owner.conversationId) ||
					task.input.origin !== undefined
				)
					throw new Error("Unverified Durable conversation owner");
				tasks.add(row.owner.taskId);
				continue;
			}
			if (!row.parent) throw new Error("Unverified Durable conversation");
			const link = links.get(row.id);
			if (
				!link ||
				row.parent.conversationId !== ROOT_CONVERSATION_ID ||
				link.at !== row.parent.at ||
				!(await storage.entry(ROOT_CONVERSATION_ID, row.parent.at, ctx))
			)
				throw new Error("Unverified Durable fork");
			const child = await readOwner(storage, row.id);
			if (
				!source ||
				!child ||
				typeof child.createdAt !== "number" ||
				!Number.isSafeInteger(child.createdAt) ||
				child.createdAt <= 0 ||
				child.sessionId !== link.sessionId ||
				child.agentId !== source.agentId ||
				child.cwd !== source.cwd ||
				child.historyTree !== source.historyTree ||
				child.internalInput !== source.internalInput ||
				child.contextDelivery !== source.contextDelivery ||
				child.revision !== source.revision
			)
				throw new Error("Unverified Durable fork owner");
			forks.add(row.id);
			routes.push({
				sessionId: link.sessionId,
				path: link.path,
				id: row.id,
				at: row.parent.at,
				createdAt: child.createdAt,
			});
			if (path && link.sessionId === sessionId && link.path === path) {
				selected = row.id;
				at = row.parent.at;
			}
		}
		cursor = page.next;
	} while (cursor);
	if (!foundRoot) throw new Error("Unverified Durable conversation root");
	if (forks.size !== expected.length || (path && selected === ROOT_CONVERSATION_ID))
		throw new Error("Missing Durable fork");
	return { forks, selected, at, source, routes };
}
