import { isMainThread, parentPort, workerData } from "node:worker_threads";
import { ownershipRow as durableOwnershipRow, fitsHistoryPage } from "@pi-square/runtime-node/durable-ownership";
import {
	type DurableHistoryWindow,
	type DurableOfflineOptions,
	isDurableFamilyReserved,
	listBoundDurableSessions,
	prepareDurableDirectory,
	readBoundDurableHistory,
	readBoundDurableHistoryWindow,
	readBoundDurablePendingOperations,
	readDurableLedgerDocument,
} from "@pi-square/runtime-pi-durable/offline";
import { z } from "zod";
import { projectFamily } from "./project-family.js";
import { projectForkDirectory } from "./project-forks.js";

const text = z.string().min(1);
const pageSize = z.number().int().min(1).max(128);
const windowRequest = z.union([
	z.strictObject({ tail: z.literal(true), limit: pageSize }),
	z.strictObject({
		offset: z.number().int().nonnegative(),
		limit: pageSize,
		revision: z.number().int().nonnegative(),
	}),
]);
const query = z.strictObject({
	directory: text,
	binding: z.strictObject({ cwd: text, agentId: text, revision: text }),
	families: z.array(text).max(32),
	projectForks: z.literal(true).optional(),
	codingDigest: z
		.string()
		.regex(/^[a-f0-9]{64}$/)
		.optional(),
	projectSubject: z
		.string()
		.regex(/^[a-f0-9]{64}$/)
		.optional(),
	request: z.discriminatedUnion("kind", [
		z.strictObject({ kind: z.literal("prepare"), create: z.boolean() }),
		z.strictObject({ kind: z.literal("ledger"), id: z.uuid(), path: text }),
		z.strictObject({ kind: z.literal("reserved"), id: text }),
		z.strictObject({ kind: z.literal("pending"), id: text, path: text }),
		z.strictObject({
			kind: z.literal("history"),
			id: text,
			path: text,
			tail: pageSize.optional(),
		}),
		z.strictObject({
			kind: z.literal("window"),
			id: text,
			path: text,
			window: windowRequest,
		}),
		z.strictObject({
			kind: z.literal("list"),
			activeFamilyPaths: z.array(text),
			ownershipOnly: z.boolean(),
			reportUnavailable: z.literal(true).optional(),
		}),
	]),
});

/** 不发送缺块的页，也不重复传输每行已经包含的附件映射。 */
export function directoryPage({ entries, deferred, revision, total }: DurableHistoryWindow) {
	if (deferred.length || !fitsHistoryPage(entries)) throw new Error("Incomplete or oversized history page");
	return { entries, deferred, revision, total };
}

/** 只处理 Main 签发的单次请求。prepare 只登记目录，不打开会话、收据或执行后端。 */
export async function run() {
	if (isMainThread || !parentPort) throw new Error("Expected private directory worker");
	const parsed = query.safeParse(workerData);
	if (!parsed.success) throw new Error("Invalid directory request");
	const { directory, binding: identity, families, projectSubject, codingDigest, request, projectForks } = parsed.data;
	const project = projectSubject && { ...identity, subject: projectSubject };
	const forks = project && projectForks ? projectForkDirectory(directory, project, codingDigest) : undefined;
	const binding = { ...identity, forks };
	const allowed = (id: string) => families.includes(id) || (!!project && !!projectFamily(project, id, codingDigest));
	const signal = AbortSignal.timeout(30000);
	switch (request.kind) {
		case "prepare":
			if (identity.agentId === "team-coordination") throw new Error("Expected session directory");
			await prepareDurableDirectory(directory, request.create);
			parentPort.postMessage(true);
			return;
		case "ledger": {
			if (
				project ||
				projectForks ||
				codingDigest ||
				families.length !== 1 ||
				families[0] !== request.id ||
				identity.agentId !== "team-coordination"
			)
				throw new Error("Untrusted ledger preview");
			const document = await readDurableLedgerDocument(
				{ ...identity, directory, sessionId: request.id, signal },
				request.path,
			);
			signal.throwIfAborted();
			parentPort.postMessage(document);
			return;
		}
		case "reserved":
			parentPort.postMessage(await isDurableFamilyReserved(directory, request.id));
			return;
		case "pending": {
			if (
				!project ||
				(!projectFamily(project, request.id, codingDigest) && !forks?.resolve(request.id, request.path))
			)
				throw new Error("Untrusted recovery request");
			const pending = await readBoundDurablePendingOperations(
				directory,
				request.id,
				request.path,
				{ ...project, forks },
				{ signal },
			);
			signal.throwIfAborted();
			parentPort.postMessage(pending);
			return;
		}
		case "window":
		case "history": {
			if (!allowed(request.id) && !forks?.resolve(request.id, request.path)) throw new Error("Untrusted history");
			if (request.kind === "window" || request.tail !== undefined) {
				const window = request.kind === "window" ? request.window : { tail: true as const, limit: request.tail };
				const result = await readBoundDurableHistoryWindow(directory, request.id, request.path, binding, {
					...window,
					signal,
				});
				const page = directoryPage(result);
				signal.throwIfAborted();
				parentPort.postMessage(request.kind === "window" ? page : page.entries);
				return;
			}
			const result = await readBoundDurableHistory(directory, request.id, request.path, binding);
			signal.throwIfAborted();
			parentPort.postMessage(result);
			return;
		}
		case "list": {
			type Problem = Parameters<NonNullable<DurableOfflineOptions["onUnavailable"]>>[0];
			const problems: Problem[] = [];
			const rows = await listBoundDurableSessions(directory, binding, {
				signal,
				activeFamilyPaths: request.activeFamilyPaths,
				onUnavailable: request.reportUnavailable ? (issue) => problems.push(issue) : undefined,
				previewRootIds: allowed,
				ownershipOnly: request.ownershipOnly,
			});
			const visible = rows.map((row) =>
				row.bound &&
				(row.id === row.familyId ? allowed(row.id) : forks?.resolve(row.id, row.path)?.familyId === row.familyId)
					? row
					: { ...durableOwnershipRow(row), bound: false },
			);
			parentPort.postMessage(request.reportUnavailable ? { rows: visible, problems } : visible);
		}
	}
}
