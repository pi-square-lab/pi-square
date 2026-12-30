import { createHash, randomUUID } from "node:crypto";
import { type BigIntStats, constants, createWriteStream, lstatSync, realpathSync } from "node:fs";
import {
	lstat,
	mkdir,
	open,
	readdir,
	readFile,
	realpath,
	rename,
	rmdir,
	statfs,
	unlink,
	writeFile,
} from "node:fs/promises";
import { basename, dirname, join, parse, resolve, sep, toNamespacedPath } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { CURRENT_SQLITE_SCHEMA_VERSION } from "@earendil-works/pi-durable/storage/sqlite";

const FORMAT = "pi-square.pi-durable/1";
const CONTEXT_FORMAT = "pi-square.pi-durable/2";
const LEDGER_FORMAT = "pi-square.pi-ledger/1";
const ROOT_MARKER = ".pi-square-root";
const SCHEMA = 3;
const DEFAULT_LIMIT = 512 * 1024 * 1024;
const SUFFIXES = ["", "-wal", "-shm", "-journal"];

export class OfflineCapacityError extends Error {}
export class FamilyBusyError extends Error {}
export class OwnershipConflictError extends Error {}

export interface CopyOptions {
	signal?: AbortSignal;
	/** 单次静止副本与备份的合计预算，不是 SQLite 或 V8 的内存上限。 */
	maxBytes?: number;
}

// 装配回滚和离线访问没有可供宿主重试的会话句柄。保留关闭未确认的原租约，直到同族重试或进程退出。
const pendingRollbacks = new Map<string, () => Promise<void>>();

async function ensureDirectory(directory: string, create: boolean): Promise<void> {
	try {
		if ((await realpath(directory)) !== directory) throw new Error("Durable directory alias rejected");
	} catch (error) {
		if (!create || (error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(directory) === directory)
			throw error;
		await ensureDirectory(dirname(directory), true);
		await mkdir(directory, { recursive: true, mode: 0o700 });
		await ensureDirectory(directory, false);
	}
}

function fileIdentity(info: { dev: bigint; ino: bigint; birthtimeNs: bigint }) {
	return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
}

export async function fileInfo(path: string) {
	return checkedFile(await lstat(path, { bigint: true }));
}

function checkedFile(info: BigIntStats) {
	if (!info.isFile() || info.nlink !== 1n) throw new Error("Durable file alias rejected");
	const identity = fileIdentity(info);
	return { identity, size: info.size, stamp: `${identity}:${info.size}:${info.mtimeNs}:${info.ctimeNs}` };
}

// 只处理固定数量的同级文件。即使有失败，也不能在交锁后留下在途文件操作。
async function settleFiles<T>(operations: Promise<T>[]) {
	return (await Promise.allSettled(operations)).map((result) => {
		if (result.status === "rejected") throw result.reason;
		return result.value;
	});
}

async function sourceFiles(path: string) {
	const entries = await settleFiles(
		SUFFIXES.map(async (suffix) => {
			try {
				return { suffix, ...(await fileInfo(path + suffix)) };
			} catch (error) {
				if (suffix && (error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
				throw error;
			}
		}),
	);
	const files = entries.filter((entry) => entry !== undefined);
	return {
		files,
		stamp: files.map(({ suffix, stamp }) => `${suffix}:${stamp}`).join("|"),
		bytes: files.reduce((total, file) => total + file.size, 0n),
	};
}

// 排他预留所有可能留下的库与 WAL 文件；先固化物理身份，再允许复制会话内容。
async function prepareScratch(scratch: string, expected: string, journal: boolean, restore: boolean) {
	const marker = join(scratch, "owner");
	const databases = ["source.sqlite", "backup.sqlite"];
	if (restore) databases.push("restore.sqlite");
	const files = databases.flatMap((name) => [name, `${name}-wal`, `${name}-shm`]);
	if (journal) files.push("source.sqlite-journal");
	const pending = await settleFiles(
		files.map(async (name) => {
			const target = join(scratch, name);
			await writeFile(target, "", { flag: "wx", mode: 0o600 });
			return (await fileInfo(target)).identity;
		}),
	);
	const identities: Record<string, string> = {};
	for (const [index, identity] of pending.entries()) identities[files[index]] = identity;
	const handle = await open(marker, "wx", 0o600);
	try {
		const owner = (await fileInfo(marker)).identity;
		const proof = JSON.stringify({ family: expected, owner, identities });
		await handle.writeFile(proof);
		await handle.sync();
		return { owner, proof, identities };
	} finally {
		await handle.close();
	}
}

async function checkEmpty(path: string, identity: string) {
	const file = await fileInfo(path);
	if (file.identity !== identity || file.size !== 0n) throw new Error("Changed Durable scratch file");
}

function retryScratch(error: unknown, attempt: number) {
	const code = (error as NodeJS.ErrnoException)?.code;
	return process.platform === "win32" && attempt < 4 && !!code && ["EPERM", "EBUSY", "EACCES"].includes(code);
}

// 仅用于可恢复的空临时槽。等待后必须仍持有原族的排他，且源目录与登记内容均未变。
// 不能重试包含复制、SQLite 备份、业务回调或正式发布的外层操作。
async function moveScratch(
	from: string,
	to: string,
	ownership: { owner: string; proof: string; identities: Record<string, string> },
	verifyLease: () => Promise<void>,
	signal?: AbortSignal,
) {
	const original = await lstat(from, { bigint: true });
	if (!original.isDirectory()) throw new Error("Invalid Durable scratch directory");
	const marker = join(from, "owner");
	for (let attempt = 0; ; attempt++) {
		if (attempt) {
			signal?.throwIfAborted();
			await delay(10 * attempt);
			signal?.throwIfAborted();
			await verifyLease();
			const current = await lstat(from, { bigint: true });
			if (
				!current.isDirectory() ||
				original.dev !== current.dev ||
				original.ino !== current.ino ||
				original.birthtimeNs !== current.birthtimeNs ||
				(await realpath(from)) !== from
			)
				throw new Error("Changed Durable scratch directory");
			const info = await fileInfo(marker);
			if (
				info.identity !== ownership.owner ||
				info.size !== BigInt(Buffer.byteLength(ownership.proof)) ||
				(await readFile(marker, "utf8")) !== ownership.proof
			)
				throw new Error("Changed Durable scratch proof");
			if ((await readdir(from)).length !== Object.keys(ownership.identities).length + 1)
				throw new Error("Changed Durable scratch files");
			for (const [name, identity] of Object.entries(ownership.identities)) {
				await checkEmpty(join(from, name), identity);
			}
		}
		await requireVacant(to);
		signal?.throwIfAborted();
		try {
			return await rename(from, to);
		} catch (error) {
			if (!retryScratch(error, attempt)) throw error;
		}
	}
}

// 同族同一时刻只有一个排他持有者。强退后只清理本族签认的副本，未知内容保留现场。
async function reclaimScratch(scratch: string, expected: string, verifyLease: () => Promise<void>) {
	try {
		await ensureDirectory(scratch, false);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return;
	}
	const directory = await lstat(scratch, { bigint: true });
	if (!directory.isDirectory()) throw new Error("Invalid Durable scratch directory");
	const names = await readdir(scratch);
	const marker = join(scratch, "owner");
	if (!names.includes("owner")) throw new Error("Unverified Durable scratch directory");
	const info = await fileInfo(marker);
	if (info.size > 4096n) throw new Error("Unverified Durable scratch directory");
	const encoded = await readFile(marker, "utf8");
	const proof: unknown = JSON.parse(encoded);
	if (
		!proof ||
		typeof proof !== "object" ||
		!("family" in proof) ||
		proof.family !== expected ||
		!("owner" in proof) ||
		proof.owner !== info.identity ||
		!("identities" in proof) ||
		!proof.identities ||
		typeof proof.identities !== "object"
	)
		throw new Error("Unverified Durable scratch directory");
	const identities = new Map(Object.entries(proof.identities));
	let remaining = names.filter((name) => name !== "owner");
	if (remaining.some((name) => !/^(source|backup|restore)\.sqlite(-wal|-shm|-journal)?$/.test(name)))
		throw new Error("Unverified Durable scratch file");
	// 独立还原使用一次性槽，下一次不会再访问它。只重试本次短时占用的文件，不重放读取。
	for (let attempt = 0; remaining.length; attempt++) {
		await settleFiles(
			remaining.map(async (name) => {
				if (identities.get(name) !== (await fileInfo(join(scratch, name))).identity)
					throw new Error("Unverified Durable scratch file");
			}),
		);
		const outcomes = await Promise.allSettled(remaining.map((name) => unlink(join(scratch, name))));
		remaining = remaining.filter((_, index) => {
			const outcome = outcomes[index];
			if (outcome.status === "fulfilled") return false;
			if (!retryScratch(outcome.reason, attempt)) throw outcome.reason;
			return true;
		});
		if (!remaining.length) break;
		await delay(10 * (attempt + 1));
		await verifyLease();
		await ensureDirectory(scratch, false);
		const current = await lstat(scratch, { bigint: true });
		if (!current.isDirectory() || fileIdentity(current) !== fileIdentity(directory))
			throw new Error("Changed Durable scratch directory");
		if ((await fileInfo(marker)).stamp !== info.stamp || (await readFile(marker, "utf8")) !== encoded)
			throw new Error("Changed Durable scratch proof");
		if ((await readdir(scratch)).length !== remaining.length + 1) throw new Error("Changed Durable scratch files");
	}
	// 先释放固定槽，再注销归属。此时只剩凭据，强退不会留下阻塞下次读取的空槽。
	const retired = `${scratch}.retired-${randomUUID()}`;
	await moveScratch(scratch, retired, { owner: info.identity, proof: encoded, identities: {} }, verifyLease);
	await unlink(join(retired, "owner"));
	await rmdir(retired);
}

// 只在静止副本上读取版本。即使 readOnly，SQLite 也可能在相邻目录建立 WAL/SHM。
export async function isolated<T>(
	scratch: string,
	path: string,
	expected: string,
	options: (CopyOptions & { restore?: true }) | undefined,
	verifyLease: () => Promise<void>,
	read: (db: DatabaseSync, target: string, restoreTarget: () => Promise<string>) => Promise<T>,
	verifyArchive?: (copy: string) => Promise<void>,
) {
	const { signal, maxBytes = DEFAULT_LIMIT } = options ?? { maxBytes: Number.MAX_SAFE_INTEGER };
	signal?.throwIfAborted();
	const source = await sourceFiles(path);
	if (verifyArchive && source.files.length !== 1) throw new Error("Unexpected Durable archive sidecar");
	// 预留一份源文件集、一次在线备份、一次还原及小型 SQLite 辅助文件。
	const required = source.bytes * (options ? 3n : 1n) + 1024n * 1024n;
	const space = await statfs(dirname(scratch), { bigint: true });
	if (!Number.isSafeInteger(maxBytes) || required > BigInt(maxBytes) || required > space.bavail * space.bsize)
		throw new OfflineCapacityError("Insufficient Durable offline capacity");
	async function unchanged() {
		signal?.throwIfAborted();
		if ((await sourceFiles(path)).stamp !== source.stamp) throw new Error("Durable source changed");
	}
	// 凭据登记完整前不占用固定恢复槽，也不复制任何源数据；半写暂存只含空占位文件和元数据。
	const staging = `${scratch}.preparing-${randomUUID()}`;
	await mkdir(staging, { mode: 0o700 });
	const ownership = await prepareScratch(
		staging,
		expected,
		source.files.some(({ suffix }) => suffix === "-journal"),
		options?.restore === true,
	);
	await moveScratch(
		staging,
		scratch,
		ownership,
		async () => {
			await verifyLease();
			await unchanged();
		},
		signal,
	);
	let value: T;
	try {
		// SQLite 会写入已存在的目标文件。清理时才发现替换已经太晚，写入前先查全套预留。
		async function emptyTarget(name: "source.sqlite" | "backup.sqlite" | "restore.sqlite") {
			if (!ownership.identities[name]) throw new Error("Unreserved Durable scratch target");
			await ensureDirectory(scratch, false);
			await settleFiles(
				SUFFIXES.map((suffix) => {
					const file = name + suffix;
					const target = join(scratch, file);
					const identity = ownership.identities[file];
					return identity ? checkEmpty(target, identity) : requireVacant(target);
				}),
			);
			signal?.throwIfAborted();
			return join(scratch, name);
		}
		const copy = await emptyTarget("source.sqlite");
		for (const { suffix, size } of source.files) {
			signal?.throwIfAborted();
			const input = await open(path + suffix, constants.O_RDONLY | constants.O_NOFOLLOW);
			try {
				await pipeline(
					input.createReadStream({ autoClose: false, end: Number(size) }),
					createWriteStream(copy + suffix, { flags: "r+" }),
					{ signal },
				);
			} finally {
				await input.close();
			}
			if ((await fileInfo(copy + suffix)).size !== size) throw new Error("Durable source changed");
		}
		await unchanged();
		await verifyArchive?.(copy);
		const db = new DatabaseSync(toNamespacedPath(copy), { readOnly: true });
		try {
			// 1.10.0 的官方打开入口会自动迁移旧版，不能用于判定版本。
			const schema = db.prepare("SELECT version FROM durable_schema WHERE singleton = 1").get();
			if (schema?.version !== SCHEMA) throw new Error("Unsupported Durable SQLite schema");
			const pages = Number(db.prepare("PRAGMA page_count").get()?.page_count);
			const size = Number(db.prepare("PRAGMA page_size").get()?.page_size);
			if (!Number.isSafeInteger(pages * size) || BigInt(pages * size) > source.bytes)
				throw new Error("Invalid Durable database size");
			value = await read(db, await emptyTarget("backup.sqlite"), () => emptyTarget("restore.sqlite"));
		} finally {
			db.close();
		}
	} finally {
		await reclaimScratch(scratch, expected, verifyLease);
	}
	// 退休也可能等待短暂占用。所有清理完成后再判断是否仍可交付原快照。
	await unchanged();
	return value;
}

export function pathIdentity(path: string) {
	return process.platform === "win32" ? path.toLowerCase() : path;
}

// 分支路径只用于目录路由，不能让库内字符串指定另一份物理文件或覆盖已有旧格式。
export function checkBranchRoute(root: string, path: string) {
	const name = basename(path);
	if (resolve(path) !== path || dirname(path) !== root || /^[.]|[<>:"|?*\\]|[. ]$|\.(pi|jsonl)$/i.test(name))
		throw new Error("Invalid Durable fork path");
}

export async function checkBranchPath(root: string, path: string) {
	checkBranchRoute(root, path);
	try {
		await lstat(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	throw new OwnershipConflictError("Conflicting Durable fork path");
}

export function familyKey(sessionId: string) {
	if (!sessionId.trim() || sessionId !== sessionId.trim())
		throw new Error("Invalid Durable storage identity or version");
	return createHash("sha256").update(JSON.stringify(sessionId)).digest("hex");
}

export function familyPath(directory: string, key: string) {
	if (!directory.trim() || !/^[a-f0-9]{64}$/.test(key) || CURRENT_SQLITE_SCHEMA_VERSION !== SCHEMA)
		throw new Error("Invalid Durable storage identity or version");
	return join(resolve(directory), `${key}.pi`, "session.sqlite");
}

export function durableFamilyPath(directory: string, sessionId: string) {
	return familyPath(directory, familyKey(sessionId));
}

function stagingDirectory(root: string, key: string) {
	return join(root, `.creating-${key}`);
}

async function occupied(path: string) {
	try {
		await lstat(path);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

/** 晋级前后都视为已占用。先查暂存再查最终位置，不漏掉两次探测之间的原子改名。 */
export async function isDurableFamilyReserved(directory: string, sessionId: string): Promise<boolean> {
	const key = familyKey(sessionId);
	await prepareDurableDirectory(directory, false);
	const family = dirname(familyPath(directory, key));
	return (await occupied(stagingDirectory(dirname(family), key))) || occupied(family);
}

async function requireVacant(path: string) {
	if (await occupied(path)) throw Object.assign(new Error("Durable destination already exists"), { code: "EEXIST" });
}

async function manifests(path: string, key: string) {
	const control = await fileInfo(join(dirname(path), "writer.lock"));
	if (control.size !== 0n) throw new Error("Invalid Durable lock");
	const root = dirname(dirname(path));
	const identity = {
		schema: SCHEMA,
		key,
		root: (await fileInfo(join(root, ROOT_MARKER))).identity,
		database: (await fileInfo(path)).identity,
		lock: control.identity,
	};
	return {
		ordinary: JSON.stringify({ format: FORMAT, ...identity }),
		context: JSON.stringify({ format: CONTEXT_FORMAT, ...identity }),
		ledger: JSON.stringify({ format: LEDGER_FORMAT, ...identity }),
		identity,
	};
}

function pendingMarker(markerId: string, expected: string) {
	return JSON.stringify({ reserved: markerId, family: expected });
}

async function reserveFamily(family: string, key: string, ledger: boolean) {
	// 固定的暂存路径是跨进程独占槽；不复用强退残留。晋级前完整写入，扫描永远看不到半份预留。
	await requireVacant(family);
	const staging = stagingDirectory(dirname(family), key);
	await mkdir(staging, { mode: 0o700 });
	const path = join(staging, "session.sqlite");
	const reservation = join(staging, "reserved.json");
	for (const file of [join(staging, "writer.lock"), path]) {
		await writeFile(file, "", { flag: "wx", mode: 0o600, flush: true });
	}
	const proof = await manifests(path, key);
	const handle = await open(reservation, "wx", 0o600);
	let reserved: string;
	try {
		reserved = pendingMarker(
			fileIdentity(await handle.stat({ bigint: true })),
			ledger ? proof.ledger : proof.ordinary,
		);
		await handle.writeFile(reserved);
		await handle.sync();
	} finally {
		await handle.close();
	}
	// 取得暂存槽前可能已有另一创建者完成晋级。POSIX rename 能覆盖空目录，必须再次核对。
	await requireVacant(family);
	await rename(staging, family);
	return { reserved, proof };
}

/** 只有列表可跳过已签认且尚无发布标记的预留，直接寻址仍要求已发布。 */
export async function isPendingFamily(path: string, key: string) {
	const family = dirname(path);
	await ensureDirectory(family, false);
	const published = join(family, "format.json");
	const marker = join(family, "reserved.json");
	if (await occupied(published)) return false;
	try {
		const info = await fileInfo(marker);
		const expected = pendingMarker(info.identity, (await manifests(path, key)).ordinary);
		if (info.size !== BigInt(Buffer.byteLength(expected)) || (await readFile(marker, "utf8")) !== expected)
			throw new Error("Unverified Durable reservation");
	} catch (error) {
		// 扫描与发布交错，发布者可能已移除预留。只有正式标记确实出现才继续按已发布族强校验。
		if ((error as NodeJS.ErrnoException).code === "ENOENT" && (await occupied(published))) return false;
		throw error;
	}
	return !(await occupied(published));
}

async function releaseAfterFailure(release: () => Promise<void>, error: unknown): Promise<never> {
	try {
		await release();
	} catch (cleanup) {
		throw new AggregateError([error, cleanup], "Durable family rollback failed");
	}
	throw error;
}

/** 只负责 Host 排他。调用方在根提交后发布，在 Harness 和存储都已关闭后交还租约。 */
export async function acquireFamily(
	directory: string,
	sessionId: string,
	sessionPath?: string,
	verifyOwner?: (copy: string, path: string, contextDelivery: boolean) => Promise<void>,
	ledger?: { signal: AbortSignal; preview?: true },
) {
	const key = familyKey(sessionId);
	if (sessionPath !== undefined && sessionPath !== familyPath(directory, key))
		throw new Error("Unowned Durable session path");
	if (!verifyOwner || sessionPath === undefined)
		return acquire(directory, key, sessionPath === undefined, undefined, ledger);
	// 既有写者可能已提交超过预览配额的历史；重开仍必须通过实际磁盘余量预检。
	const lease = await acquire(
		directory,
		key,
		false,
		{
			maxBytes: ledger?.preview ? DEFAULT_LIMIT : Number.MAX_SAFE_INTEGER,
			signal: ledger?.signal,
		},
		ledger,
	);
	try {
		await lease.offline((copy) => verifyOwner(copy, lease.path, lease.contextDelivery));
		return lease;
	} catch (error) {
		return releaseAfterFailure(lease.release, error);
	}
}

/** 枚举时尚不知道根会话 ID；读取方在交付前必须以库内 owner 反验目录摘要。 */
export async function readFamily<T>(
	directory: string,
	key: string,
	options: CopyOptions,
	read: (copy: string, restoreTarget: () => Promise<string>, contextDelivery: boolean) => Promise<T>,
	purpose?: "verify-backup",
) {
	options.signal?.throwIfAborted();
	// 只有显式演练需要第三套库文件。外部查询参数不能改变临时槽布局。
	const { maxBytes, signal } = options;
	const lease = await acquire(directory, key, false, {
		maxBytes,
		signal,
		restore: purpose === "verify-backup" ? true : undefined,
	});
	let result: T;
	try {
		result = await lease.offline((copy, restore) => read(copy, restore, lease.contextDelivery));
	} catch (error) {
		return releaseAfterFailure(lease.release, error);
	}
	await lease.release();
	return result;
}

// 先拒绝旧产品路径，再检查物理目录。未签认的根不能用于扫描、预留或创建旁挂文件。
export function validateRoot(root: string) {
	if (process.platform === "win32" && !/^[a-z]:\\/i.test(root)) throw new Error("Invalid pi-square Durable root");
	const retired = root
		.replaceAll("\\", "/")
		.split("/")
		.some(
			(name) =>
				/^\.?tengen2?(?:data)?(?:[._-]|$)/i.test(name.trimEnd()) ||
				/\.jsonl(?:\.|$)/i.test(name) ||
				(process.platform === "win32" && (/[. ]$/.test(name) || /~\d+(?:\.|$)/.test(name))),
		);
	if (resolve(root) !== root || dirname(root) === root || retired) throw new Error("Invalid pi-square Durable root");
}

// 同一 Worker 可并发首次打开多个族，共享登记过程而不是共享后续锁或校验结果。
const initializing = new Map<string, Promise<string>>();
function checkRoot(root: string, fresh: boolean, ledger: boolean) {
	if (!fresh || ledger) return inspectRoot(root, fresh, ledger);
	const pending = initializing.get(root);
	if (pending) return pending;
	const ready = inspectRoot(root, true, false).finally(() => initializing.delete(root));
	initializing.set(root, ready);
	return ready;
}

export function inspectRoot(root: string, fresh: boolean, ledger: boolean) {
	return inspectTaggedRoot(root, fresh, ledger ? LEDGER_FORMAT : "pi-square.sessions/1");
}

// 使用相同的排他标记，但绝不让灾备根被会话或账本初始化为可写根。
export function inspectRecoveryRoot(root: string, fresh: boolean) {
	return inspectTaggedRoot(root, fresh, "pi-square.recovery/1");
}

async function inspectTaggedRoot(root: string, fresh: boolean, format: string) {
	validateRoot(root);
	// 先逐段核对祖先；直接对完整路径 realpath 会穿过联接点探测已退役的目录。
	let current = parse(root).root;
	for (const name of root.slice(current.length).split(sep)) {
		current = join(current, name);
		try {
			if (!(await lstat(current)).isDirectory()) throw new Error("Durable directory alias rejected");
		} catch (error) {
			if (!fresh || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			break;
		}
	}
	await ensureDirectory(root, fresh);
	const tag = join(root, ROOT_MARKER);
	const dir = await lstat(root, { bigint: true });
	if (!dir.isDirectory()) throw new Error("Invalid Durable root");
	const proof = (marker: string) =>
		JSON.stringify({
			format,
			root,
			directory: fileIdentity(dir),
			marker,
		});
	if (!(await occupied(tag))) {
		if (!fresh || (await readdir(root)).length) throw new Error("Unowned Durable root");
		const handle = await open(tag, "wx", 0o600);
		try {
			await handle.writeFile(proof(fileIdentity(await handle.stat({ bigint: true }))));
			await handle.sync();
		} finally {
			await handle.close();
		}
	}
	const info = await fileInfo(tag);
	const expected = proof(info.identity);
	if (info.size !== BigInt(Buffer.byteLength(expected)) || (await readFile(tag, "utf8")) !== expected)
		throw new Error("Invalid Durable session or ledger root");
	return info.stamp;
}

/** 只允许受信宿主在创建任何收据或取目录快照前显式初始化空根。 */
export async function prepareDurableDirectory(directory: string, create: boolean): Promise<void> {
	await checkRoot(directory, create, false);
}

async function acquire(
	directory: string,
	key: string,
	fresh: boolean,
	offline?: CopyOptions & { restore?: true },
	ledger?: { signal: AbortSignal },
) {
	const path = familyPath(directory, key);
	const family = dirname(path);
	const root = dirname(family);
	const marker = join(family, "format.json");
	const lock = join(family, "writer.lock");
	const scratch = join(root, `.offline-${key}`);
	validateRoot(directory);
	const rollback = pendingRollbacks.get(path);
	if (rollback) await rollback();
	ledger?.signal.throwIfAborted();
	const rootStamp = await checkRoot(root, fresh, !!ledger);
	const created = fresh ? await reserveFamily(family, key, !!ledger) : undefined;
	await ensureDirectory(family, false);
	const reservation = join(family, "reserved.json");
	let original = fresh ? undefined : await fileInfo(marker);
	const proof = created?.proof ?? (await manifests(path, key));
	if (original && original.size > 4096n) throw new Error("Unsupported or unowned Durable format");
	const base = ledger ? proof.ledger : proof.ordinary;
	const expected = original ? await readFile(marker, "utf8") : base;
	const contextDelivery = !ledger && expected === proof.context;
	if (!contextDelivery && expected !== base) throw new Error("Unsupported or unowned Durable format");
	async function verifyRoot() {
		if ((await checkRoot(root, false, !!ledger)) !== rootStamp) throw new Error("Changed Durable root");
	}
	async function verify() {
		await verifyRoot();
		await ensureDirectory(family, false);
		const current = await fileInfo(marker);
		if (
			current.stamp !== original?.stamp ||
			current.size !== BigInt(Buffer.byteLength(expected)) ||
			(await readFile(marker, "utf8")) !== expected ||
			(await manifests(path, key)).ordinary !== proof.ordinary
		)
			throw new Error("Unsupported or unowned Durable format");
	}
	if (!fresh) await verify();

	// 空控制文件不存会话数据，不删除、不靠超时抢占；进程强退时由操作系统释放 SQLite 锁。
	// Windows SQLite 不会像 node:fs 那样自动处理长路径。仅在驱动边界转换，归属与路由仍用原路径。
	const control = new DatabaseSync(toNamespacedPath(lock), { timeout: 0 });
	try {
		// BEGIN IMMEDIATE 在零字节文件旁也会创建 journal；这里只需要文件锁，永不提交内容。
		control.exec("PRAGMA journal_mode = MEMORY; BEGIN IMMEDIATE");
	} catch (error) {
		control.close();
		if (error instanceof Error && "errcode" in error && error.errcode === 5) {
			throw new FamilyBusyError("Durable family already has a writer", { cause: error });
		}
		throw error;
	}
	let sealed = false;
	let releasing: Promise<void> | undefined;
	let active: Promise<unknown> | undefined;
	function release() {
		// 封存不可逆。关闭失败只允许重试原句柄的关闭，不恢复该租约的读写能力。
		sealed = true;
		releasing ??= Promise.allSettled([active]).then(() => {
			try {
				if (control.isOpen) control.close();
			} catch (error) {
				releasing = undefined;
				pendingRollbacks.set(path, release);
				throw error;
			}
			pendingRollbacks.delete(path);
		});
		return releasing;
	}
	try {
		if (created) {
			if ((await manifests(path, key)).ordinary !== proof.ordinary) throw new Error("Changed Durable reservation");
		} else {
			await verify();
			await reclaimScratch(scratch, expected, verifyHeld);
			if (!offline) {
				await isolated(scratch, path, expected, undefined, verifyHeld, async () => undefined);
				await verify();
			}
		}
	} catch (error) {
		return releaseAfterFailure(release, error);
	}

	async function verifyHeld() {
		await verify();
		if (!control.isOpen || !control.isTransaction) throw new Error("Lost Durable scratch lease");
	}
	async function use<T>(operation: () => Promise<T>): Promise<T> {
		if (sealed || active) throw new Error("Durable lease released or in use");
		try {
			const result = operation();
			active = result;
			return await result;
		} finally {
			active = undefined;
		}
	}
	return {
		path,
		contextDelivery,
		// Worker 的快照端口是同步的，不能在已经交锁、被换锁或撤权后继续返回旧投影。
		assertLedgerHeld() {
			ledger?.signal.throwIfAborted();
			const info = (file: string) => checkedFile(lstatSync(file, { bigint: true }));
			if (
				!ledger ||
				!original ||
				sealed ||
				!control.isOpen ||
				!control.isTransaction ||
				realpathSync(family) !== family ||
				info(marker).stamp !== original.stamp ||
				info(join(root, ROOT_MARKER)).stamp !== rootStamp ||
				info(path).identity !== proof.identity.database ||
				info(lock).identity !== proof.identity.lock ||
				info(lock).size !== 0n
			)
				throw new Error("Lost Durable ledger lease");
		},
		publish: (withContext = false) =>
			use(async () => {
				await verifyRoot();
				if (
					!created ||
					(ledger && withContext) ||
					pendingMarker((await fileInfo(reservation)).identity, base) !== created.reserved ||
					(await manifests(path, key)).ordinary !== proof.ordinary ||
					(await readFile(reservation, "utf8")) !== created.reserved ||
					!(await lstat(path)).size
				) {
					throw new Error("Cannot publish Durable family");
				}
				// 仅持有原租约的创建者能发布；先完整写入并同步，再以单次改名切换可见性。
				const staged = join(family, ".format.json.tmp");
				const published = withContext ? proof.context : base;
				const handle = await open(staged, "wx", 0o600);
				let identity: string;
				try {
					identity = fileIdentity(await handle.stat({ bigint: true }));
					await handle.writeFile(published);
					await handle.sync();
				} finally {
					await handle.close();
				}
				await requireVacant(marker);
				if (
					(await manifests(path, key)).ordinary !== proof.ordinary ||
					(await fileInfo(staged)).identity !== identity ||
					(await readFile(staged, "utf8")) !== published
				)
					throw new Error("Changed Durable publication");
				ledger?.signal.throwIfAborted();
				await rename(staged, marker);
				if (ledger) {
					original = await fileInfo(marker);
					if (original.identity !== identity) throw new Error("Changed ledger publication");
					await verifyHeld();
				}
				await unlink(reservation);
			}),
		offline: <T>(read: (copyPath: string, restoreTarget: () => Promise<string>) => Promise<T>) =>
			use(async () => {
				if (fresh) throw new Error("Expected an existing Durable family");
				await verify();
				const result = await isolated(
					scratch,
					path,
					expected,
					offline ?? {},
					verifyHeld,
					async (db, target, restoreTarget) => {
						await backup(db, toNamespacedPath(target), { progress: () => offline?.signal?.throwIfAborted() });
						offline?.signal?.throwIfAborted();
						return read(target, restoreTarget);
					},
				);
				await verify();
				offline?.signal?.throwIfAborted();
				return result;
			}),
		retainRollback(dispose: () => Promise<void>) {
			pendingRollbacks.set(path, dispose);
		},
		release,
	};
}
