import { isManagedStorageMarker } from "../conversations/session-directory-protection.js";

const metadata = /^\.pi[-_]square(?:-dev|-debug)?$/i;

function portableComponent(name: string): boolean {
	return (
		!!name &&
		!/[\\/:\0]|[. ]$/.test(name) &&
		!/^\.?tengen2?(?:data)?(?:[._-]|$)/i.test(name) &&
		!isManagedStorageMarker(name)
	);
}

/** 根名称同时用于 ZIP 前缀和本机目录，必须是单个可移植的路径分量。 */
export function isPortableProjectName(name: string): boolean {
	return portableComponent(name) && !metadata.test(name);
}

export function isSessionArchivePath(path: string): boolean {
	const parts = path.toLowerCase().split(/[\\/]/);
	return parts.some((name, i) => isManagedStorageMarker(name) || (metadata.test(name) && parts[i + 1] === "sessions"));
}

/** 项目 ZIP 不是会话备份。只允许批量项目初始化的空 sessions 目录，不能认领其中任何条目。 */
export function isPortableProjectEntry(path: string, directory: boolean, read: () => Buffer): boolean {
	const parts = path.toLowerCase().replace(/\/$/, "").split("/");
	if (!parts.every(portableComponent)) return false;
	for (let index = 0; index < parts.length; index++) {
		if (!metadata.test(parts[index])) continue;
		if (parts[index + 1] === "sessions") return directory && index + 2 === parts.length;
		if (parts[index + 1] === "task-states.json" && index + 2 === parts.length && !directory)
			return portableTaskStates(read());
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
		return !("sessionPath" in state || "sessionId" in state);
	});
}
