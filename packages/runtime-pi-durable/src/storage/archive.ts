import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { statfs } from "node:fs/promises";
import { join, sep, toNamespacedPath } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { pipeline } from "node:stream/promises";
import type { HistoryEntry } from "@pi-square/runtime-core";
import { iterateConversationHistory } from "@pi-square/runtime-core/conversation";
import { checkIntegrity, fingerprint } from "./backup.js";
import {
	type CopyOptions,
	familyKey,
	familyPath,
	fileInfo,
	inspectRecoveryRoot,
	inspectRoot,
	isolated,
	OfflineCapacityError,
	pathIdentity,
	readFamily,
	validateRoot,
} from "./lease.js";
import { captureBinding, type DurableOfflineBinding, inspectSnapshot } from "./offline.js";

/** 由受信宿主单独保管；摘要不是签名，不能接受存档自带的收据。 */
export interface DurableArchiveReceipt {
	readonly version: 1;
	readonly id: string;
	readonly contextDelivery: boolean;
	readonly digest: string;
}

export interface DurableRecoveryReceipt extends Omit<DurableArchiveReceipt, "version"> {
	readonly version: 2;
}

function independentRoots(directory: string, recoveryDirectory: string) {
	validateRoot(directory);
	validateRoot(recoveryDirectory);
	const source = pathIdentity(directory) + sep;
	const target = pathIdentity(recoveryDirectory) + sep;
	if (source.startsWith(target) || target.startsWith(source)) throw new Error("Overlapping Durable recovery roots");
}

function archiveScope(
	directory: string,
	familyId: string,
	owner: DurableOfflineBinding,
	id: string,
	recovery?: { directory: string },
) {
	const binding = captureBinding(owner);
	const key = familyKey(familyId);
	const path = familyPath(directory, key);
	const location = recovery ? recovery.directory : directory;
	const file = join(location, `.offline-${key}.${recovery ? "recovery" : "archive"}-${id}`);
	const inspect = () => (recovery ? inspectRecoveryRoot(location, false) : inspectRoot(location, false, false));
	async function seal(root: string, contextDelivery: boolean, checksum: string) {
		const { cwd, agentId, revision } = binding;
		const { identity } = await fileInfo(file);
		// v1 字节合同保持不变；灾备收据另绑定灾备根路径、根标记及新映像身份。
		const proof = [
			...(recovery ? ["pi-square.recovery/2", location] : ["pi-square.archive/1"]),
			id,
			root,
			identity,
			path,
			cwd,
			agentId,
			revision,
			contextDelivery,
			checksum,
		];
		return createHash("sha256").update(JSON.stringify(proof)).digest("hex");
	}
	return { key, path, file, location, binding, seal, inspect, detached: recovery ? (true as const) : undefined };
}

type ArchiveScope = ReturnType<typeof archiveScope>;

async function persistImage(copy: string, file: string, checksum: string, signal?: AbortSignal) {
	signal?.throwIfAborted();
	await pipeline(createReadStream(copy), createWriteStream(file, { flags: "wx", mode: 0o600, flush: true }), {
		signal,
	});
	if ((await fingerprint(file, signal)) !== checksum) throw new Error("Durable archive copy mismatch");
}

/** 第三份磁盘预算用于持久映像。只有原锁交还、临时槽清理和源复查均成功才交付收据。 */
export async function archiveDurableFamily(
	directory: string,
	familyId: string,
	owner: DurableOfflineBinding,
	{ signal, maxBytes }: CopyOptions = {},
): Promise<DurableArchiveReceipt> {
	const id = randomUUID();
	const { key, path, file, binding, seal } = archiveScope(directory, familyId, owner, id);
	signal?.throwIfAborted();
	const root = await inspectRoot(directory, false, false);
	const result = await readFamily(directory, key, { signal, maxBytes }, async (copy, _, contextDelivery) => {
		const db = new DatabaseSync(toNamespacedPath(copy), { readOnly: true });
		try {
			checkIntegrity(db);
		} finally {
			db.close();
		}
		const checksum = await fingerprint(copy, signal);
		await inspectSnapshot(copy, path, { binding, signal, contextDelivery, archive: {} });
		if ((await inspectRoot(directory, false, false)) !== root) throw new Error("Changed Durable archive root");
		await persistImage(copy, file, checksum, signal);
		return {
			contextDelivery,
			digest: await seal(root, contextDelivery, checksum),
			stamp: (await fileInfo(file)).stamp,
		};
	});
	if ((await inspectRoot(directory, false, false)) !== root || (await fileInfo(file)).stamp !== result.stamp)
		throw new Error("Changed Durable archive");
	signal?.throwIfAborted();
	return { version: 1, id, contextDelivery: result.contextDelivery, digest: result.digest };
}

function parseReceipt(receipt: unknown, expected: 1 | 2) {
	if (
		!receipt ||
		typeof receipt !== "object" ||
		Object.keys(receipt).length !== 4 ||
		!("version" in receipt) ||
		!("id" in receipt) ||
		!("contextDelivery" in receipt) ||
		!("digest" in receipt)
	)
		throw new Error("Invalid Durable archive receipt");
	const { version, id, contextDelivery, digest } = receipt;
	if (
		version !== expected ||
		typeof id !== "string" ||
		!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id) ||
		typeof contextDelivery !== "boolean" ||
		typeof digest !== "string" ||
		!/^[a-f0-9]{64}$/.test(digest)
	)
		throw new Error("Invalid Durable archive receipt");
	return { id, contextDelivery, digest };
}

async function withVerifiedImage<T>(
	{ file, seal, inspect, location, key }: ArchiveScope,
	{ contextDelivery, digest }: ReturnType<typeof parseReceipt>,
	{ signal, maxBytes }: CopyOptions,
	read: (target: string, checksum: string) => Promise<T>,
) {
	signal?.throwIfAborted();
	const root = await inspect();
	const stamp = (await fileInfo(file)).stamp;
	const verify = async () => {
		if ((await inspect()) !== root || (await fileInfo(file)).stamp !== stamp)
			throw new Error("Changed Durable archive");
	};
	const verifyCopy = async (copy: string) => {
		const checksum = await fingerprint(copy, signal);
		if ((await seal(root, contextDelivery, checksum)) !== digest) throw new Error("Durable archive receipt mismatch");
		return checksum;
	};
	// 即使进程在清理前退出，临时槽的归属标记也不能留下独立保管的收据摘要。
	const slot = randomUUID();
	const scratch = join(location, `.offline-${key}.recover-${slot}`);
	const result = await isolated(
		scratch,
		file,
		slot,
		{ signal, maxBytes },
		verify,
		async (db, target) => {
			checkIntegrity(db);
			await backup(db, toNamespacedPath(target), { progress: () => signal?.throwIfAborted() });
			return read(target, await verifyCopy(target));
		},
		async (copy) => {
			await verifyCopy(copy);
		},
	);
	await verify();
	signal?.throwIfAborted();
	return result;
}

function restoreHistory(scope: ArchiveScope, receipt: ReturnType<typeof parseReceipt>, options: CopyOptions) {
	const { binding, path, detached } = scope;
	const { signal } = options;
	return withVerifiedImage(scope, receipt, options, async (target) => {
		const histories = new Map<string, HistoryEntry[]>();
		const rows = await inspectSnapshot(target, path, {
			binding,
			signal,
			contextDelivery: receipt.contextDelivery,
			archive: {
				detached,
				collect(session, page) {
					const history = histories.get(session) ?? [];
					for (const { row } of iterateConversationHistory(page)) history.push(row);
					histories.set(session, history);
				},
			},
		});
		return rows.map(({ id }) => ({ id, history: histories.get(id) ?? [] }));
	});
}

/** 只还原可见历史。即使原族缺失，也不创建、替换或重新发布任何可写族。 */
export async function restoreDurableArchive(
	directory: string,
	familyId: string,
	owner: DurableOfflineBinding,
	receipt: unknown,
	options: CopyOptions = {},
) {
	const record = parseReceipt(receipt, 1);
	return restoreHistory(archiveScope(directory, familyId, owner, record.id), record, options);
}

/** 仅在原根仍能核验时预置。不得把用户提供的裸 SQLite、未核验的复制件或灾备收据作为来源。 */
export async function provisionDurableRecovery(
	directory: string,
	recoveryDirectory: string,
	familyId: string,
	owner: DurableOfflineBinding,
	receipt: unknown,
	{ signal, maxBytes }: CopyOptions = {},
): Promise<DurableRecoveryReceipt> {
	independentRoots(directory, recoveryDirectory);
	const record = parseReceipt(receipt, 1);
	const source = archiveScope(directory, familyId, owner, record.id);
	const id = randomUUID();
	const destination = archiveScope(directory, familyId, source.binding, id, { directory: recoveryDirectory });
	const { contextDelivery } = record;
	const result = await withVerifiedImage(source, record, { signal, maxBytes }, async (copy, checksum) => {
		await inspectSnapshot(copy, source.path, { binding: source.binding, signal, contextDelivery, archive: {} });
		signal?.throwIfAborted();
		const root = await inspectRecoveryRoot(recoveryDirectory, true);
		const space = await statfs(recoveryDirectory, { bigint: true });
		if ((await fileInfo(copy)).size > space.bavail * space.bsize)
			throw new OfflineCapacityError("Insufficient Durable recovery capacity");
		await persistImage(copy, destination.file, checksum, signal);
		return {
			root,
			digest: await destination.seal(root, contextDelivery, checksum),
			stamp: (await fileInfo(destination.file)).stamp,
		};
	});
	if ((await destination.inspect()) !== result.root || (await fileInfo(destination.file)).stamp !== result.stamp)
		throw new Error("Changed Durable recovery image");
	signal?.throwIfAborted();
	return { version: 2, id, contextDelivery, digest: result.digest };
}

/** 原根只作逻辑授权键。所有文件访问和临时副本都在已预置的独立根中。 */
export async function restoreDurableRecovery(
	directory: string,
	recoveryDirectory: string,
	familyId: string,
	owner: DurableOfflineBinding,
	receipt: unknown,
	options: CopyOptions = {},
) {
	independentRoots(directory, recoveryDirectory);
	const record = parseReceipt(receipt, 2);
	const scope = archiveScope(directory, familyId, owner, record.id, { directory: recoveryDirectory });
	return restoreHistory(scope, record, options);
}
