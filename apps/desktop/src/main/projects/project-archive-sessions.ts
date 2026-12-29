import { posix } from "node:path";
import { isManagedBatchSessionPath } from "../batch-tasks/batch-session-path.js";
import { isManagedStorageMarker } from "../conversations/session-directory-protection.js";

/** 项目 ZIP v1 只能改写 JSONL 路径，不能迁移受管存储、锁或单独的批次绑定。 */
export function isPortableProjectEntry(path: string, directory: boolean, read: () => Buffer): boolean {
	const parts = posix.normalize(path.replaceAll("\\", "/")).toLowerCase().split("/").filter(Boolean);
	if (parts.some(isManagedStorageMarker)) return false;
	for (let index = 0; index < parts.length; index++) {
		if (parts[index] !== ".pi-square") continue;
		if (parts[index + 1] === "task-states.json" && index + 2 === parts.length && !directory)
			return portableTaskStates(read());
		if (parts[index + 1] !== "sessions") continue;
		const storage = parts.slice(index + 2);
		// 专属任务在首次回执前可能只有空目录。原 JSONL 子会话使用 .subagents。
		if (storage.length && (directory || storage.length > 1) && storage[0] !== ".subagents") return false;
		if (
			storage.some((name) =>
				/^(?:\.(?:session-admission|creating|offline)-|session\.sqlite(?:$|-)|writer\.lock$)|\.pi$/.test(name),
			)
		)
			return false;
	}
	return true;
}

function portableTaskStates(bytes: Buffer): boolean {
	let states: unknown;
	try {
		states = JSON.parse(bytes.toString("utf8"));
	} catch {
		// 无法核实绑定时不能承诺归档可恢复。
		return false;
	}
	if (!states || typeof states !== "object" || Array.isArray(states)) return false;
	return Object.values(states).every((state: unknown) => {
		if (!state || typeof state !== "object" || Array.isArray(state)) return false;
		if (!("sessionPath" in state)) return true;
		return typeof state.sessionPath === "string" && !isManagedBatchSessionPath(state.sessionPath);
	});
}
