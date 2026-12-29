import { lstatSync } from "node:fs";
import { isAbsolute, join, parse, sep } from "node:path";
import type { SshHelperTarget } from "@pi-square/ssh-transport";
import { app } from "electron";
import { desktopDevelopmentRoot } from "../agent-runtime/durable-entries.js";

/** helper 将在远端执行。打包与开发各只有一个可信来源，不从 cwd 或环境补找。 */
export function resolveSshHelperBinary({ os, arch }: SshHelperTarget): string | undefined {
	if ((os !== "linux" && os !== "darwin") || (arch !== "amd64" && arch !== "arm64")) return;
	const base = app.isPackaged ? process.resourcesPath : desktopDevelopmentRoot();
	if (!base || !isAbsolute(base)) return;
	const root = app.isPackaged ? join(base, "ssh-helper") : join(base, "..", "ssh-helper", "dist");
	const path = join(root, `${os}-${arch}`, "pi-square-ssh-helper");
	let current = parse(path).root;
	for (const part of path.slice(current.length).split(sep)) {
		if (/^\.?tengen2?$/i.test(part)) return;
		current = join(current, part);
		const stat = lstatSync(current, { throwIfNoEntry: false });
		if (!stat || stat.isSymbolicLink()) return;
		if (current === path) return stat.isFile() && stat.nlink === 1 ? path : undefined;
		if (!stat.isDirectory()) return;
	}
}
