import { lstatSync } from "node:fs";
import { isAbsolute, join, parse, resolve, sep } from "node:path";

export function isRetiredPathSegment(name: string) {
	return /^\.?tengen2?(?:data)?(?:[._-]|$)/i.test(name) || /\.jsonl(?:\.|$)/i.test(name);
}

// 此处必须先按字面路径拒绝，再逐级核验。不能先 realpath，或在链接下查找最近存在的父目录。
export function assertCliStorageRoot(directory: string): void {
	const { root } = parse(directory);
	const names = directory.slice(root.length).split(sep);
	if (
		!isAbsolute(directory) ||
		(process.platform === "win32" && !/^[a-z]:\\$/i.test(root)) ||
		resolve(directory) !== directory ||
		names.some(
			(name) =>
				!name ||
				isRetiredPathSegment(name) ||
				(process.platform === "win32" && (/[. ]$/.test(name) || /~\d+(?:\.|$)/.test(name))),
		)
	)
		throw new Error("Invalid pi-square storage root");
	let current = root;
	for (const name of names) {
		current = join(current, name);
		const info = lstatSync(current, { throwIfNoEntry: false });
		if (!info) break;
		if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Invalid pi-square storage root alias");
	}
}
