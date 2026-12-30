import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { join, toNamespacedPath } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { pipeline } from "node:stream/promises";
import type { HistoryEntry } from "@pi-square/runtime-core";
import { iterateConversationHistory } from "@pi-square/runtime-core/conversation";
import { checkIntegrity, fingerprint } from "./backup.js";
import { type CopyOptions, familyKey, familyPath, fileInfo, inspectRoot, isolated, readFamily } from "./lease.js";
import { captureBinding, type DurableOfflineBinding, inspectSnapshot } from "./offline.js";

/** 由受信宿主单独保管；摘要不是签名，不能接受存档自带的收据。 */
export interface DurableArchiveReceipt {
	readonly version: 1;
	readonly id: string;
	readonly contextDelivery: boolean;
	readonly digest: string;
}

function archiveScope(directory: string, familyId: string, owner: DurableOfflineBinding, id: string) {
	const binding = captureBinding(owner);
	const key = familyKey(familyId);
	const path = familyPath(directory, key);
	const file = join(directory, `.offline-${key}.archive-${id}`);
	async function seal(root: string, contextDelivery: boolean, checksum: string) {
		const { cwd, agentId, revision } = binding;
		const { identity } = await fileInfo(file);
		const proof = [
			"pi-square.archive/1",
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
	return { key, path, file, binding, seal };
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
		signal?.throwIfAborted();
		await pipeline(createReadStream(copy), createWriteStream(file, { flags: "wx", mode: 0o600, flush: true }), {
			signal,
		});
		if ((await fingerprint(file, signal)) !== checksum) throw new Error("Durable archive copy mismatch");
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

/** 只还原可见历史。即使原族缺失，也不创建、替换或重新发布任何可写族。 */
export async function restoreDurableArchive(
	directory: string,
	familyId: string,
	owner: DurableOfflineBinding,
	receipt: unknown,
	{ signal, maxBytes }: CopyOptions = {},
) {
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
		version !== 1 ||
		typeof id !== "string" ||
		!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id) ||
		typeof contextDelivery !== "boolean" ||
		typeof digest !== "string" ||
		!/^[a-f0-9]{64}$/.test(digest)
	)
		throw new Error("Invalid Durable archive receipt");
	const { key, path, file, binding, seal } = archiveScope(directory, familyId, owner, id);
	signal?.throwIfAborted();
	const root = await inspectRoot(directory, false, false);
	const stamp = (await fileInfo(file)).stamp;
	const verify = async () => {
		if ((await inspectRoot(directory, false, false)) !== root || (await fileInfo(file)).stamp !== stamp)
			throw new Error("Changed Durable archive");
	};
	const verifyCopy = async (copy: string) => {
		if ((await seal(root, contextDelivery, await fingerprint(copy, signal))) !== digest)
			throw new Error("Durable archive receipt mismatch");
	};
	const scratch = join(directory, `.offline-${key}.recover-${randomUUID()}`);
	const result = await isolated(
		scratch,
		file,
		digest,
		{ signal, maxBytes },
		verify,
		async (db, target) => {
			checkIntegrity(db);
			await backup(db, toNamespacedPath(target), { progress: () => signal?.throwIfAborted() });
			await verifyCopy(target);
			const histories = new Map<string, HistoryEntry[]>();
			const rows = await inspectSnapshot(target, path, {
				binding,
				signal,
				contextDelivery,
				archive: {
					collect(session, page) {
						const history = histories.get(session) ?? [];
						for (const { row } of iterateConversationHistory(page)) history.push(row);
						histories.set(session, history);
					},
				},
			});
			return rows.map(({ id }) => ({ id, history: histories.get(id) ?? [] }));
		},
		verifyCopy,
	);
	await verify();
	signal?.throwIfAborted();
	return result;
}
