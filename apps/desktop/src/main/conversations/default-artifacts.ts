import { lstat, readdir, realpath, rmdir, unlink } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { isSessionWorkspaceName } from "./session-paths.js";

function within(root: string, path: string) {
	const child = relative(root, path);
	return child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

async function directoryIdentity(path: string) {
	const info = await lstat(path, { bigint: true });
	if (!info.isDirectory() || !info.ino || relative(path, await realpath(path)) !== "")
		throw new Error("Unverified artifact directory");
	return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
}

function missing(error: unknown) {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

// Claw 的子进程不在桌面 RuntimeHost 中，持锁时不能按空闲处理，也不在清理时回收锁。
async function clawSessionBusy(root: string) {
	const metadata = join(root, ".tengen");
	const sessions = join(metadata, "sessions");
	try {
		await directoryIdentity(metadata);
		await directoryIdentity(sessions);
		return (await readdir(sessions)).some((name) => /\.jsonl\.(?:owner\.)?lock$/i.test(name));
	} catch (error) {
		if (missing(error)) return false;
		throw error;
	}
}

// 显式绑定的目录不一定叫 .tengen/sessions。按存储标记保留整个混合根，
// 包括同目录的旧会话、相邻文件和未完成发布的预留；不凭单独的 .sqlite 扩展名判断。
const managedMarker =
	/^(?:[a-f0-9]{64}\.pi|\.(?:session-admission|creating|offline)-[a-f0-9]{64}.*|physical-operations(?:\.identity)?)$/i;
const datedWorkspace = /^\d{4}-\d{2}-\d{2}$/;

/** 保留每层会话元数据；目录只在清理后确认为空时移除，不递归删除检查后新出现的内容。 */
export async function clearDefaultArtifacts(
	root: string,
	scope: "conversation" | "claw",
	occupied: () => readonly string[],
): Promise<"running" | undefined> {
	const claw = scope === "claw";
	const busy = () => occupied().some((path) => within(root, path) || within(path, root));
	if (busy()) return "running";
	let identity: string;
	try {
		identity = await directoryIdentity(root);
	} catch (error) {
		if (missing(error)) return;
		throw error;
	}
	if (claw && (await clawSessionBusy(root))) return "running";

	async function clear(
		dir: string,
		expected: string,
		keep: boolean,
		journal = false,
	): Promise<"running" | "kept" | "removed"> {
		const entries = await readdir(dir, { withFileTypes: true });
		if (entries.some((entry) => managedMarker.test(entry.name))) return "kept";
		for (const entry of entries) {
			const name = entry.name.toLowerCase();
			if (
				name === ".tengen" ||
				(claw && dir === root && name === "memory.md") ||
				(journal && name === "journal.md")
			) {
				keep = true;
				continue;
			}
			if ((await directoryIdentity(dir)) !== expected) throw new Error("Artifact directory changed");
			if ((claw && dir === root && (await clawSessionBusy(root))) || busy()) return "running";
			const path = join(dir, entry.name);
			if (entry.isDirectory()) {
				const dated = claw && dir === root && datedWorkspace.test(name);
				const workspace = dated || (dir === root && isSessionWorkspaceName(name));
				const result = await clear(path, await directoryIdentity(path), workspace, dated);
				if (result === "running") return result;
				if (result === "kept") keep = true;
			} else {
				// unlink 不跟随符号链接，也不能把替换后的目录当作文件递归清空。
				await unlink(path);
			}
		}
		if (keep) return "kept";
		if ((await directoryIdentity(dir)) !== expected) throw new Error("Artifact directory changed");
		if (busy()) return "running";
		await rmdir(dir);
		return "removed";
	}
	return (await clear(root, identity, true)) === "running" ? "running" : undefined;
}
