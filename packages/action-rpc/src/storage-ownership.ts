import { randomUUID } from "node:crypto";
import {
	type BigIntStats,
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	mkdirSync,
	opendirSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";

export const PRODUCT = "pi-square";
export const DEFAULT_CONFIG_DIR_NAME = ".pi-square";
export const PI_SQUARE_HOME_ENV = "PI_SQUARE_HOME";
export const PI_SQUARE_CONFIG_DIR_ENV = "PI_SQUARE_CONFIG_DIR";
export const STORAGE_OWNER_FILE = ".pi-square-owner.json";
export type RootKind = "home" | "bootstrap" | "update-cache" | "update-store" | "credentials";
export interface StorageRoot {
	readonly root: string;
	readonly kind: RootKind;
	readonly id: string;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// 旧产品名和配置目录在任何文件系统探测之前拒绝，不能靠打开其中的文件再判定归属。
export function assertStorageSegment(segment: string): void {
	if (
		!segment ||
		segment === "." ||
		segment === ".." ||
		/[\\/:\0]/.test(segment) ||
		/[. ]$/.test(segment) ||
		/^\.?tengen2?(?:data)?(?:[._-]|$)/i.test(segment) ||
		(process.platform === "win32" && /~\d+(?:\.|$)/.test(segment))
	)
		throw new Error("Invalid pi-square storage path");
}

export function storagePath(path: string, home?: string): string {
	const expanded = home && /^~[\\/]/.test(path) ? `${home}${sep}${path.slice(2)}` : path;
	const { root } = parse(expanded);
	if (!isAbsolute(expanded) || (process.platform === "win32" && !/^[a-z]:[\\/]$/i.test(root))) {
		throw new Error("Invalid pi-square storage path");
	}
	const segments = expanded
		.slice(root.length)
		.split(sep === "\\" ? /[\\/]/ : "/")
		.filter(Boolean);
	if (!segments.length) throw new Error("Invalid pi-square storage path");
	for (const segment of segments) assertStorageSegment(segment);
	return resolve(expanded);
}

function stat(path: string): BigIntStats | undefined {
	return lstatSync(path, { bigint: true, throwIfNoEntry: false });
}

// 不用 realpath 跟随链接后再判断，否则首次访问就可能落到旧产品目录。
function directory(path: string, create: boolean): BigIntStats | undefined {
	let current = parse(path).root;
	let info: BigIntStats | undefined;
	for (const segment of path.slice(current.length).split(sep)) {
		current = join(current, segment);
		info = stat(current);
		if (!info && create) {
			mkdirSync(current, { mode: 0o700, recursive: true });
			info = stat(current);
		}
		if (!info) return undefined;
		if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Invalid pi-square directory or link");
	}
	return info;
}

function empty(path: string): boolean {
	const dir = opendirSync(path);
	try {
		return dir.readSync() === null;
	} finally {
		dir.closeSync();
	}
}

export function checkStorageFile(path: string): BigIntStats | undefined {
	const info = stat(path);
	if (info && (!info.isFile() || info.nlink !== 1n)) throw new Error("Invalid pi-square file or link");
	return info;
}

// 文件可能在 lstat 和 open 之间被替换。核对实际描述符后才读取正文。
export function readStorageJson(path: string): Record<string, unknown> | undefined {
	const info = checkStorageFile(path);
	if (!info) return undefined;
	const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
	try {
		const current = fstatSync(fd, { bigint: true });
		if (
			!current.isFile() ||
			current.nlink !== 1n ||
			current.ino !== info.ino ||
			current.dev !== info.dev ||
			current.size > 1024n * 1024n
		) {
			throw new Error("Invalid pi-square storage file identity or size");
		}
		const text = readFileSync(fd, "utf8");
		let value: unknown;
		try {
			value = JSON.parse(text);
		} catch {
			// JSON 解析异常可能包含端点凭据，不传播有问题的文本。
			throw new Error("Invalid pi-square storage JSON");
		}
		if (!isRecord(value)) throw new Error("Invalid pi-square storage JSON");
		return value;
	} finally {
		closeSync(fd);
	}
}

// wx 创建与第一次写入之间，另一个进程可能看见零长度标记。只等待同一文件，
// 绝不接管、删除或改写残留标记；非空的错误内容和多重链接仍立即拒绝。
function readOwner(file: string) {
	const first = checkStorageFile(file);
	if (!first) return undefined;
	if (first.size === 0n) {
		const delay = new Int32Array(new SharedArrayBuffer(4));
		for (let attempt = 0; attempt < 10; attempt++) {
			Atomics.wait(delay, 0, 0, 5);
			const latest = checkStorageFile(file);
			if (!latest || latest.dev !== first.dev || latest.ino !== first.ino)
				throw new Error("Changed pi-square storage marker");
			if (latest.size !== 0n) break;
		}
	}
	const owner = readStorageJson(file);
	if (!owner) throw new Error("Missing pi-square storage marker");
	return owner;
}

export function storageRoot(path: string, kind: RootKind, mode: "initialize" | "open"): StorageRoot;
export function storageRoot(path: string, kind: RootKind, mode: "optional"): StorageRoot | undefined;
export function storageRoot(
	path: string,
	kind: RootKind,
	mode: "initialize" | "open" | "optional",
): StorageRoot | undefined {
	const root = storagePath(path);
	const info = directory(root, mode === "initialize");
	if (!info) {
		if (mode === "optional") return undefined;
		throw Object.assign(new Error("Missing pi-square storage root"), { code: "ENOENT" });
	}
	const file = join(root, STORAGE_OWNER_FILE);
	const dev = String(info.dev);
	const ino = String(info.ino);
	const marker = readOwner(file);
	if (!marker && mode !== "open") {
		if (empty(root)) {
			if (mode === "optional") return undefined;
			const owner = { schemaVersion: 1, product: PRODUCT, kind, root, dev, ino, id: randomUUID() };
			try {
				writeFileSync(file, `${JSON.stringify(owner)}\n`, { flag: "wx", mode: 0o600 });
			} catch (error) {
				if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
			}
		}
		// 首读和空目录判定之间也可能已有其他宿主发布。仅以只读方式重新验证。
		const published = storageRoot(root, kind, "open");
		const current = directory(root, false);
		if (current?.dev !== info.dev || current.ino !== info.ino) throw new Error("Changed pi-square storage root");
		return published;
	}
	if (
		!marker ||
		marker.schemaVersion !== 1 ||
		marker.product !== PRODUCT ||
		marker.kind !== kind ||
		typeof marker.root !== "string" ||
		relative(root, storagePath(marker.root)) !== "" ||
		marker.dev !== dev ||
		marker.ino !== ino ||
		typeof marker.id !== "string" ||
		!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(marker.id)
	) {
		throw new Error("Invalid pi-square storage ownership");
	}
	return { root, kind, id: marker.id };
}

export function writeStorageJson(owner: StorageRoot, name: string, payload: unknown): void {
	const path = join(owner.root, name);
	const temp = `${path}.${randomUUID()}.tmp`;
	const data = `${JSON.stringify(payload, null, 2)}\n`;
	if (Buffer.byteLength(data) > 1024 * 1024) throw new Error("Oversized pi-square storage JSON");
	if (storageRoot(owner.root, owner.kind, "open").id !== owner.id)
		throw new Error("Changed pi-square storage ownership");
	checkStorageFile(path);
	const fd = openSync(temp, "wx", 0o600);
	try {
		try {
			writeFileSync(fd, data);
		} finally {
			closeSync(fd);
		}
		renameSync(temp, path);
	} catch (error) {
		rmSync(temp, { force: true });
		throw error;
	}
}
