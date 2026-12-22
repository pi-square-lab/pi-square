import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

// 显式绑定的存储根不一定叫 .tengen/sessions。不能凭单个普通 .sqlite 文件认领目录。
const managedMarker =
	/^(?:[a-f0-9]{64}\.pi|\.(?:session-admission|creating|offline)-[a-f0-9]{64}.*|physical-operations(?:\.identity)?)$/i;

export function isManagedStorageMarker(name: string): boolean {
	return managedMarker.test(name);
}

export function isSessionStorageEntry(name: string): boolean {
	return name.toLowerCase() === ".tengen" || isManagedStorageMarker(name);
}

// 只有项目自己的旧 JSONL 及附属文件可以按原有项目删除合同处理，不能据此授权删除嵌套项目。
async function hasUnknownSessionEntries(directory: string): Promise<boolean> {
	const files = await readdir(directory, { withFileTypes: true });
	return files.some(
		(file) =>
			!file.isFile() ||
			!/(?:\.jsonl(?:\.(?:owner\.)?lock)?|\.snapshot\.json|^agent-(?:modes|bindings)\.json)$/i.test(file.name),
	);
}

/** 整目录移动或删除前的只读检查。只有项目级回收允许原有顶层 JSONL，产物和任务没有此权限。 */
export async function hasProtectedSessionStorage(
	root: string,
	kind: "project" | "artifacts" = "project",
): Promise<boolean> {
	try {
		if (!(await lstat(root)).isDirectory()) return true;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
		throw error;
	}
	const metadata = join(root, ".tengen");
	const pending = [root];
	for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
		for (const entry of await readdir(dir, { withFileTypes: true })) {
			const child = join(dir, entry.name);
			if (isSessionStorageEntry(entry.name) && !(kind === "project" && child === metadata && entry.isDirectory()))
				return true;
			if (dir === metadata && entry.name.toLowerCase() === "sessions") {
				if (!entry.isDirectory() || (await hasUnknownSessionEntries(child))) return true;
			} else if (entry.isDirectory()) pending.push(child);
		}
	}
	return false;
}
