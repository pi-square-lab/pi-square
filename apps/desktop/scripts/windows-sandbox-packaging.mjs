import { chmodSync, constants, copyFileSync, lstatSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import binaries from "./windows-sandbox-binaries.json" with { type: "json" };

export const WINDOWS_SANDBOX_BINARY_NAMES = Object.freeze(binaries);

function checkDirectory(directory) {
	const info = lstatSync(directory, { throwIfNoEntry: false });
	if (!info) return false;
	if (!info.isDirectory() || (process.platform === "win32" && realpathSync.native(directory) !== resolve(directory))) {
		throw new Error(`[prepare-pack] invalid Windows sandbox directory: ${directory}`);
	}
	return true;
}

export function stageWindowsSandboxBinaries({ sourceDir, destinationDir }) {
	const present = checkDirectory(sourceDir);
	const missing = WINDOWS_SANDBOX_BINARY_NAMES.filter((name) => {
		const file = present && lstatSync(join(sourceDir, name), { throwIfNoEntry: false });
		if (!file) return true;
		if (!file.isFile() || file.nlink !== 1 || !file.size) {
			throw new Error(`[prepare-pack] invalid Windows sandbox binary: ${name}`);
		}
		return false;
	});
	if (missing.length > 0) {
		throw new Error(
			`[prepare-pack] required Windows sandbox binaries are missing from ${sourceDir}: ${missing.join(", ")}`,
		);
	}

	// prepare-pack 已创建 sandbox 父目录。只允许本轮新目录，不能混入旧文件。
	if (!checkDirectory(dirname(destinationDir))) throw new Error("[prepare-pack] missing sandbox staging parent");
	mkdirSync(destinationDir);
	try {
		for (const binaryName of WINDOWS_SANDBOX_BINARY_NAMES) {
			const destinationPath = join(destinationDir, binaryName);
			copyFileSync(join(sourceDir, binaryName), destinationPath, constants.COPYFILE_EXCL);
			if (process.platform !== "win32") chmodSync(destinationPath, 0o755);
		}
	} catch (error) {
		rmSync(destinationDir, { recursive: true, force: true });
		throw error;
	}
}
