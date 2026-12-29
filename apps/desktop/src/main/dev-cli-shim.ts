import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, chmod, copyFile, lstat, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { getAgentDir } from "@pi-square/coding-agent/config";

const execFileAsync = promisify(execFile);

const DEV_CLI_DIR = ".desktop-dev";
const LAUNCHER_SOURCE_NAME = "pi-square-dev-cli-launcher.mjs";
const LAUNCHER_BINARY_BASE_NAME = "pi-square-dev-cli-launcher";
const PI_SQUARE_CLI_BINARY_BASE_NAME = "pi-square-cli-app";
const PI_SQUARE_COMMAND_NAMES = process.platform === "win32" ? ["pi-square.exe"] : ["pi-square"];

interface DevCliShimOptions {
	appRoot: string;
	electronPath: string;
	mainEntryPath: string;
}

interface DevPiSquareCliShimOptions {
	appRoot: string;
	cliAppRoot: string;
}

async function isExecutable(path: string): Promise<boolean> {
	try {
		await access(path, process.platform === "win32" ? constants.F_OK : constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

async function writeFileIfChanged(path: string, content: string): Promise<boolean> {
	try {
		const current = await readFile(path, "utf8");
		if (current === content) return false;
	} catch {
		// Missing or unreadable launcher source: rewrite it below.
	}
	await writeFile(path, content, "utf8");
	return true;
}

async function copyFileIfChanged(sourcePath: string, targetPath: string): Promise<void> {
	try {
		const [sourceStats, targetStats] = await Promise.all([stat(sourcePath), stat(targetPath)]);
		if (sourceStats.size === targetStats.size && sourceStats.mtimeMs <= targetStats.mtimeMs) return;
	} catch {
		// Missing or unreadable target: copy it below.
	}
	await copyFile(sourcePath, targetPath);
}

export function createLauncherSource(options: DevCliShimOptions): string {
	// Use spawn + explicit pipe forwarding instead of spawnSync's "inherit".
	// On Windows, GUI-subsystem children (Electron) inheriting a Go-created
	// stdin pipe handle end up with a stream that Node's readline sees as
	// already closed — the agent-rpc child exits before the handshake byte
	// is ever read. Manual forwarding gives the child a Node-managed pipe
	// it can actually read. Mac/Linux work both ways; we use the same
	// strategy everywhere for consistency.
	return `import { spawn } from "node:child_process";

const electronPath = ${JSON.stringify(options.electronPath)};
const mainEntryPath = ${JSON.stringify(options.mainEntryPath)};
const appRoot = ${JSON.stringify(options.appRoot)};

const child = spawn(electronPath, [mainEntryPath, ...process.argv.slice(2)], {
\tcwd: appRoot,
\tstdio: ["pipe", "pipe", "pipe"],
\twindowsHide: true,
});

child.on("error", (err) => {
\tconsole.error(err.message);
\tprocess.exit(1);
});

// The child may close stdin before its final frame; preserve its exit status on EPIPE.
function reportStreamError(error) {
	if (error.code !== "EPIPE") console.error(error.message);
}
process.stdin.on("error", reportStreamError);
child.stdin.on("error", reportStreamError);
process.stdin.pipe(child.stdin);
child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);

child.on("close", (code, signal) => {
\tprocess.stdin.unpipe(child.stdin);
\tprocess.stdin.pause();
\tprocess.exitCode = code ?? (signal ? 1 : 0);
});
`;
}

function getCurrentPlatformArchId(): string {
	return `${process.platform}-${process.arch}`;
}

function getLauncherBinaryName(): string {
	return process.platform === "win32" ? `${LAUNCHER_BINARY_BASE_NAME}.exe` : LAUNCHER_BINARY_BASE_NAME;
}

function getPiSquareCliBinaryName(): string {
	return process.platform === "win32" ? `${PI_SQUARE_CLI_BINARY_BASE_NAME}.exe` : PI_SQUARE_CLI_BINARY_BASE_NAME;
}

async function buildDevLauncher(appRoot: string, entry: string, binaryPath: string): Promise<string> {
	// Windows 会复制启动器。嵌入绝对路径而非依赖相邻文件；Base64 避免 -ldflags 拆分含空格的路径。
	const { stdout } = await execFileAsync("node", ["-p", "process.execPath"], { cwd: appRoot, windowsHide: true });
	const node = Buffer.from(stdout.trim()).toString("base64");
	const script = Buffer.from(entry).toString("base64");
	await execFileAsync(
		"go",
		[
			"build",
			"-trimpath",
			"-ldflags",
			`-s -w -X main.devNode=${node} -X main.devEntry=${script}`,
			"-o",
			binaryPath,
			".",
		],
		{
			cwd: join(appRoot, "native", "cli-launcher"),
			windowsHide: true,
		},
	);
	await ensureMacosAdHocSignature(binaryPath);
	await assertExecutable(binaryPath);
	return binaryPath;
}

interface SignatureDependencies {
	readonly platform?: NodeJS.Platform;
	readonly exec?: (file: string, args: readonly string[]) => Promise<unknown>;
}

/** QA 允许验证已有签名，但不能在本机自动签名。 */
export async function ensureMacosAdHocSignature(
	binaryPath: string,
	dependencies: SignatureDependencies = {},
): Promise<boolean> {
	if ((dependencies.platform ?? process.platform) !== "darwin") return false;
	const exec = dependencies.exec ?? ((file, args) => execFileAsync(file, [...args]));
	try {
		await exec("codesign", ["--verify", binaryPath]);
		return false;
	} catch (error) {
		throw new Error(`Dev CLI signature invalid; signing is not authorized: ${binaryPath}`, { cause: error });
	}
}

async function assertExecutable(path: string): Promise<void> {
	if (!(await isExecutable(path))) {
		throw new Error(`Dev CLI shim is not executable: ${path}`);
	}
}

export async function ensureDevCliShim(options: DevCliShimOptions): Promise<string> {
	const shimDir = join(options.appRoot, DEV_CLI_DIR, getCurrentPlatformArchId());
	const sourcePath = join(shimDir, LAUNCHER_SOURCE_NAME);
	const binaryPath = join(shimDir, getLauncherBinaryName());

	await mkdir(shimDir, { recursive: true });

	await writeFileIfChanged(sourcePath, createLauncherSource(options));
	return buildDevLauncher(options.appRoot, sourcePath, binaryPath);
}

export async function ensureDevPiSquareCliShim(options: DevPiSquareCliShimOptions): Promise<string> {
	const shimDir = join(options.appRoot, DEV_CLI_DIR, getCurrentPlatformArchId());
	const binaryPath = join(shimDir, getPiSquareCliBinaryName());
	const entry = join(shimDir, "pi-square-cli.mjs");
	await mkdir(shimDir, { recursive: true });
	// 其他工作区也参与 CLI 构建，不能只比较 cli-host 自身的时间戳。
	const compileScriptPath = join(options.cliAppRoot, "scripts", "compile-standalone.mjs");
	await execFileAsync("node", [compileScriptPath, "--outfile", entry], {
		cwd: options.appRoot,
		windowsHide: true,
	});
	return buildDevLauncher(options.appRoot, entry, binaryPath);
}

function createPiSquareCommandShim(piSquareCliAppPath: string): string {
	if (process.platform === "win32") {
		return ["@echo off", `"${piSquareCliAppPath}" %*`, ""].join("\r\n");
	}

	return ["#!/usr/bin/env sh", `exec "${piSquareCliAppPath}" "$@"`, ""].join("\n");
}

async function assertShimDestination(path: string): Promise<void> {
	const entry = await lstat(path).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
		return undefined;
	});
	if (entry && (!entry.isFile() || entry.nlink !== 1)) throw new Error("Unexpected CLI shim file link");
}

export async function ensurePiSquareCommandShim(piSquareCliAppPath: string): Promise<string> {
	await assertExecutable(piSquareCliAppPath);
	const binDir = join(getAgentDir(), "bin");
	await mkdir(binDir, { recursive: true });
	if (!(await lstat(binDir)).isDirectory()) throw new Error("Unexpected CLI shim directory link");
	const shimPaths = PI_SQUARE_COMMAND_NAMES.map((name) => join(binDir, name));
	for (const path of shimPaths) {
		await assertShimDestination(path);
		if (process.platform === "win32") await assertShimDestination(`${path}.target`);
	}
	await Promise.all(
		shimPaths.map((shimPath) =>
			process.platform === "win32" && shimPath.endsWith(".exe")
				? copyFileIfChanged(piSquareCliAppPath, shimPath)
				: writeFileIfChanged(shimPath, createPiSquareCommandShim(piSquareCliAppPath)),
		),
	);
	for (const shimPath of shimPaths) {
		if (process.platform === "win32") {
			await writeFileIfChanged(`${shimPath}.target`, piSquareCliAppPath);
		} else {
			await access(shimPath, constants.F_OK);
			await chmod(shimPath, 0o755);
		}
		await assertExecutable(shimPath);
	}
	return shimPaths[0];
}
