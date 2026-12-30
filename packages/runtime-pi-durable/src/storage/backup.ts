import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { toNamespacedPath } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { type CopyOptions, familyKey, familyPath, readFamily } from "./lease.js";
import { byLatest, type DurableSessionInfo, inspectSnapshot } from "./offline.js";

export async function fingerprint(path: string, signal?: AbortSignal) {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
	return hash.digest("hex");
}

export function checkIntegrity(db: DatabaseSync) {
	if (db.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok")
		throw new Error("Invalid Durable backup integrity");
}

/** 整族离线演练。两份副本都不发布、不调度，绝不在原目录恢复或切换归属。 */
export async function verifyDurableFamilyBackup(
	directory: string,
	familyId: string,
	path: string,
	options: CopyOptions = {},
): Promise<DurableSessionInfo[]> {
	const key = familyKey(familyId);
	if (path !== familyPath(directory, key)) throw new Error("Unowned Durable session path");
	const { signal } = options;
	return readFamily(
		directory,
		key,
		options,
		async (copy, restoreTarget, contextDelivery) => {
			let restored: string;
			const db = new DatabaseSync(toNamespacedPath(copy), { readOnly: true });
			try {
				checkIntegrity(db);
				restored = await restoreTarget();
				await backup(db, toNamespacedPath(restored), { progress: () => signal?.throwIfAborted() });
			} finally {
				db.close();
			}
			const check = new DatabaseSync(toNamespacedPath(restored), { readOnly: true });
			try {
				checkIntegrity(check);
			} finally {
				check.close();
			}
			// 比较两次备份到全新文件的结果，而非活动主文件：未决任务、子会话及关联也必须保留。
			if ((await fingerprint(copy, signal)) !== (await fingerprint(restored, signal)))
				throw new Error("Durable backup mismatch");
			const original = await inspectSnapshot(copy, path, { signal, contextDelivery });
			const recovered = await inspectSnapshot(restored, path, { signal, contextDelivery });
			if (!isDeepStrictEqual(original, recovered)) throw new Error("Durable restored directory mismatch");
			return recovered.sort(byLatest);
		},
		"verify-backup",
	);
}
