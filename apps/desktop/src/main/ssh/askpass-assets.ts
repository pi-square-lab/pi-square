import { lstatSync } from "node:fs";
import { isAbsolute, join, parse, sep } from "node:path";
import { app } from "electron";
import { desktopDevelopmentRoot } from "../agent-runtime/durable-entries.js";

// Windows OpenSSH 需要原生可执行文件；两个入口复用随包启动器，不共享令牌和凭据。
export function findLauncher(): { launcher: string; entry: string } | undefined {
	const tag = `${process.platform}-${process.arch}`;
	const root = app.isPackaged ? process.resourcesPath : desktopDevelopmentRoot();
	if (!root || !isAbsolute(root)) return;
	const directory = app.isPackaged ? join(root, "cli-app", "bin", tag) : join(root, "dist", "git-ssh", tag);
	let current = parse(directory).root;
	for (const part of directory.slice(current.length).split(sep)) {
		if (/^\.?tengen2?(data)?([._-]|$)/i.test(part)) return;
		current = join(current, part);
		const stat = lstatSync(current, { throwIfNoEntry: false });
		if (!stat?.isDirectory() || stat.isSymbolicLink()) return;
	}
	const launcher = join(directory, process.platform === "win32" ? "pi-square-git-ssh.exe" : "pi-square-git-ssh");
	const entry = join(directory, "git-ssh-client.cjs");
	for (const path of [launcher, entry]) {
		const stat = lstatSync(path, { throwIfNoEntry: false });
		if (!stat?.isFile() || stat.nlink !== 1) return;
	}
	return { launcher, entry };
}
