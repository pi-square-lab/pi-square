import { lstatSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { SshHelperTarget } from "@pi-square/ssh-transport";
import { app } from "electron";
import { desktopDevelopmentRoot } from "../agent-runtime/durable-entries.js";
import { isBundledSshDirectory } from "./bundled-assets.js";

/** helper 将在远端执行。打包与开发各只有一个可信来源，不从 cwd 或环境补找。 */
export function resolveSshHelperBinary({ os, arch }: SshHelperTarget): string | undefined {
	if ((os !== "linux" && os !== "darwin") || (arch !== "amd64" && arch !== "arm64")) return;
	const base = app.isPackaged ? process.resourcesPath : desktopDevelopmentRoot();
	if (!base || !isAbsolute(base)) return;
	const root = app.isPackaged ? join(base, "ssh-helper") : join(base, "..", "ssh-helper", "dist");
	const directory = join(root, `${os}-${arch}`);
	if (!isBundledSshDirectory(directory)) return;
	const path = join(directory, "pi-square-ssh-helper");
	const stat = lstatSync(path, { throwIfNoEntry: false });
	return stat?.isFile() && stat.nlink === 1 ? path : undefined;
}
