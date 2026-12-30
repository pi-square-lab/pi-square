import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { inspectSessionPath, isSessionStorageEntry } from "../conversations/session-directory-protection.js";

/** 只接受本批根会话；路径形状不能替代目录归属和当前授权核验。 */
export function isManagedBatchSessionPath(path: string | undefined, directory: string): path is string {
	return (
		typeof path === "string" &&
		path === resolve(path) &&
		basename(path) === "session.sqlite" &&
		/^[a-f0-9]{64}\.pi$/.test(basename(dirname(path))) &&
		dirname(dirname(path)) === directory
	);
}

export function isBatchDirectoryName(name: string): boolean {
	return typeof name === "string" && !!name && !/[\\/:\0]|[. ]$/.test(name) && !isSessionStorageEntry(name);
}

export async function isBatchSource(path: string): Promise<boolean> {
	return (
		typeof path === "string" &&
		isBatchDirectoryName(basename(path)) &&
		typeof (await inspectSessionPath(path, "directory")) === "object"
	);
}

/** join 会吞掉路径别名和上级片段，因此先验证原始根，再检查每一级及最终文件。 */
export async function batchMetadataFile(project: string, name: "meta.json" | "task-states.json") {
	if (!isAbsolute(project) || project !== resolve(project) || !isBatchDirectoryName(basename(project)))
		throw new Error("Invalid batch project path");
	const file = join(project, ".pi-square", name);
	const check = await inspectSessionPath(file, "file");
	if (check === "unsafe") throw new Error("Unsafe batch metadata");
	return { file, exists: check !== "missing" };
}
