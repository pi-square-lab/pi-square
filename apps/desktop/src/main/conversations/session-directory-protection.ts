import { lstat, readdir } from "node:fs/promises";
import { basename, isAbsolute, join, parse, resolve, sep } from "node:path";

// 存储根可以由宿主显式指定；不能只按目录名保护，更不能靠读取旧文件头判断。
const managedMarker =
	/^(?:[a-f0-9]{64}\.pi|\.(?:session-admission|creating|offline)-[a-f0-9]{64}.*|physical-operations(?:\.identity)?|\.pi-square-(?:root|owner\.json)|\.pi-ledger)$/i;
const retired = /^\.?tengen2?(?:data)?(?:[._-]|$)/i;
const historical = /\.jsonl(?:\.|$)/i;

/** 目录授权由调用方核实；模式与 Agent 索引不得再从旧目录、文件名或旁挂派生。 */
export function assertSessionMetadataPath(path: string) {
	const parts = path.replaceAll("\\", "/").split("/");
	if (parts.some((part) => historical.test(part) || retired.test(part))) throw new Error("Unverified session path");
}

export function isManagedStorageMarker(name: string): boolean {
	return managedMarker.test(name);
}

export function isSessionStorageEntry(name: string): boolean {
	return (
		retired.test(name) ||
		/^\.pi[-_]square(?:-dev|-debug)?$/i.test(name) ||
		historical.test(name) ||
		isManagedStorageMarker(name)
	);
}

/** 先拒绝旧目录和路径别名，再逐级探测。直接 lstat 叶子或 realpath 都会穿过祖先链接。 */
export async function inspectSessionPath(
	path: string,
	kind: "directory" | "file",
): Promise<"missing" | "unsafe" | { identity: string }> {
	let current = parse(path).root;
	if (!isAbsolute(path) || path !== resolve(path) || current === path) return "unsafe";
	if (process.platform === "win32" && !/^[a-z]:\\$/i.test(current)) return "unsafe";
	const parts = path.slice(current.length).split(sep);
	if (
		parts.some(
			(part) =>
				retired.test(part) ||
				historical.test(part) ||
				/[\\:\0]|[. ]$/.test(part) ||
				(process.platform === "win32" && /~\d+(?:\.|$)/.test(part)),
		)
	)
		return "unsafe";
	try {
		for (const part of parts) {
			current = join(current, part);
			const stat = await lstat(current, { bigint: true });
			if (stat.isSymbolicLink()) return "unsafe";
			if (current === path && kind === "file") {
				if (!stat.isFile() || stat.nlink !== 1n) return "unsafe";
			} else if (!stat.isDirectory()) return "unsafe";
			if (current === path) return { identity: `${stat.dev}:${stat.ino}:${stat.birthtimeNs}` };
		}
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return "missing";
		throw error;
	}
	return "unsafe";
}

/** 回收整个目录时，一旦发现受保护的子树就拒绝；不进入旧产品目录，也不跟随链接。 */
export async function hasProtectedSessionStorage(
	root: string,
	kind: "project" | "artifacts" | "home" = "project",
): Promise<boolean> {
	if (isSessionStorageEntry(basename(root))) return true;
	const initial = await inspectSessionPath(root, "directory");
	if (initial === "missing") return false;
	if (initial === "unsafe") return true;
	const metadata = join(root, ".pi-square");
	const pending = [root];
	for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
		if (dir !== root && typeof (await inspectSessionPath(dir, "directory")) === "string") return true;
		const names = await readdir(dir);
		// 批量任务初始建空 sessions 目录；其中即使只有未知文件，也不具备递归删除权限。
		if (dir === join(metadata, "sessions") && names.length) return true;
		for (const name of names) {
			const child = join(dir, name);
			// 仅允许清理项目自身不含会话的元数据，嵌套项目和存储标记始终保护。
			const projectMetadata = kind === "project" && child === metadata;
			if (isSessionStorageEntry(name) && !projectMetadata) return true;
			const stat = await lstat(child);
			if (stat.isDirectory()) pending.push(child);
			else if (projectMetadata || !stat.isFile() || stat.nlink !== 1) return true;
		}
	}
	const latest = await inspectSessionPath(root, "directory");
	return typeof latest === "string" || latest.identity !== initial.identity;
}
