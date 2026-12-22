import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

/** 仅用于阻止整目录移动或删除；不能据此向单个会话授予删除权。 */
export async function hasProtectedSessionStorage(project: string): Promise<boolean> {
	const metadata = join(project, ".tengen");
	const directory = join(metadata, "sessions");
	try {
		if (!(await lstat(metadata)).isDirectory() || !(await lstat(directory)).isDirectory()) return true;
		const files = await readdir(directory, { withFileTypes: true });
		// 未登记的受管族、任务子目录和创建预留在丢失回执后仍需要保留。
		return files.some(
			(file) =>
				!file.isFile() ||
				!/(?:\.jsonl(?:\.(?:owner\.)?lock)?|\.snapshot\.json|^agent-(?:modes|bindings)\.json)$/i.test(file.name),
		);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
		throw error;
	}
}
