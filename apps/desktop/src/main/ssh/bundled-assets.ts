import { lstatSync } from "node:fs";
import { isAbsolute, join, parse, sep } from "node:path";

/** 远端程序和本机认证启动器必须来自同一产品，不跟随目录链接或短名称。 */
export function isBundledSshDirectory(directory: string): boolean {
	if (!isAbsolute(directory)) return false;
	let current = parse(directory).root;
	const parts = directory.slice(current.length).split(sep);
	if (
		parts.some(
			(part) =>
				/^\.?tengen2?(?:data)?(?:[._-]|$)/i.test(part) ||
				(process.platform === "win32" && (/[. ]$/.test(part) || /~\d+(?:\.|$)/.test(part))),
		)
	)
		return false;
	for (const part of parts) {
		current = join(current, part);
		const stat = lstatSync(current, { throwIfNoEntry: false });
		if (!stat?.isDirectory() || stat.isSymbolicLink()) return false;
	}
	return true;
}
