import { spawn } from "node:child_process";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import type { ForegroundCommandOperations } from "@pi-square/runtime-tools";
import { getNodeShellCommandPrefix, prependCommandPrefixes, resolveNodeShell } from "../../coding/host/node-shell.js";
import { getSandboxShellGrant, isPathInsideRoot } from "../sandbox-permissions.js";
import type { NodeSandboxEnvironment, NodeSandboxShell } from "./contracts.js";
import { resolveGitGlobalConfig } from "./git-config.js";
import {
	appendPathEntryIfMissing,
	buildSandboxToolchainEnv,
	type PreparedSandboxToolchain,
	prepareSandboxToolchainState,
	type ResolvedHostToolchain,
	readSandboxEnv,
	readSandboxEnvEntry,
	resolveHostToolchain,
	SANDBOX_PACKAGE_MANAGER_ENV_KEYS,
} from "./toolchain-env.js";
import {
	buildWindowsSandboxPolicy,
	getWindowsSensitiveDenyRoots,
	type WindowsSandboxPolicy,
} from "./windows-policy.js";

const WINDOWS_SANDBOX_HOST_FILENAME = "pi-square-windows-sandbox-host.exe";
const WINDOWS_SANDBOX_HOST_RELATIVE_DIRS = [
	"sandbox/windows",
	"sandbox/bin",
	"sandbox/windows-sandbox-cli",
	"sandbox",
] as const;
const ENV_WHITELIST = [
	"PATH",
	"PATHEXT",
	"SystemRoot",
	"COMSPEC",
	"ProgramFiles",
	"ProgramFiles(x86)",
	"ProgramData",
	...SANDBOX_PACKAGE_MANAGER_ENV_KEYS,
	"SCOOP",
	"SCOOP_GLOBAL",
	"PI_SQUARE_MANAGED_PYTHON_SITE_PACKAGES",
	"PI_SQUARE_MANAGED_PYTHON_SCRIPTS",
	"PI_SQUARE_HOME",
	"PI_SQUARE_ACTION_RPC_ENDPOINT_FILE",
	"PI_SQUARE_DESKTOP_EXE",
	"PI_SQUARE_CLI_APP_PATH",
] as const;

type WindowsSandboxBackend = "auto" | "elevated" | "unelevated";

export interface BuildWindowsSandboxEnvOptions {
	readonly cwd?: string;
	readonly homeDir?: string;
	readonly allowNetwork?: boolean;
	readonly toolchain?: ResolvedHostToolchain;
	readonly prepared?: PreparedSandboxToolchain;
	readonly fileExists?: (path: string) => boolean;
	readonly realpath?: (path: string) => string;
	readonly readTextFile?: (path: string) => string;
}

export function resolveWindowsSandboxHostPath(explicitPath?: string): string {
	const moduleDir = dirname(fileURLToPath(import.meta.url));
	const runtimeCoreRootCandidates = [
		resolvePath(moduleDir, "../.."),
		resolvePath(moduleDir, "../../../packages/runtime-core"),
		resolvePath(moduleDir, "../../../runtime-core"),
		resolvePath(moduleDir, "../../../../runtime-core"),
		resolvePath(process.cwd(), "packages/runtime-core"),
		resolvePath(process.cwd(), "../runtime-core"),
		resolvePath(process.cwd(), "runtime-core"),
	];
	const autoDetectedCandidates = runtimeCoreRootCandidates.flatMap((rootDir) =>
		WINDOWS_SANDBOX_HOST_RELATIVE_DIRS.map((relativeDir) =>
			resolvePath(rootDir, relativeDir, WINDOWS_SANDBOX_HOST_FILENAME),
		),
	);
	const candidates = [explicitPath, process.env.PI_SQUARE_WINDOWS_SANDBOX_HOST_PATH, ...autoDetectedCandidates].filter(
		(value): value is string => typeof value === "string" && value.trim().length > 0,
	);

	for (const candidate of candidates) {
		if (existsSync(candidate)) return candidate;
	}

	const searched = candidates.map((item) => `  - ${item}`).join("\n");
	throw new Error(
		`Windows sandbox host not found. Set PI_SQUARE_WINDOWS_SANDBOX_HOST_PATH or place ${WINDOWS_SANDBOX_HOST_FILENAME} in packages/runtime-core/sandbox/bin.` +
			`\nSearched:\n${searched}`,
	);
}

function resolvePiSquareCliAppPath(env: NodeSandboxEnvironment | undefined): string | undefined {
	const value = env?.PI_SQUARE_CLI_APP_PATH ?? process.env.PI_SQUARE_CLI_APP_PATH;
	return typeof value === "string" && value.length > 0 && existsSync(value) ? value : undefined;
}

async function createPiSquareCliShim(
	tempRoot: string,
	env: NodeSandboxEnvironment | undefined,
): Promise<string | undefined> {
	const piSquareCliAppPath = resolvePiSquareCliAppPath(env);
	if (!piSquareCliAppPath) return undefined;
	const shimDir = join(tempRoot, "bin");
	await mkdir(shimDir, { recursive: true });
	await copyFile(piSquareCliAppPath, join(shimDir, "pi-square.exe"));
	return shimDir;
}

function setCaseInsensitiveEnv(
	entries: Map<string, { readonly key: string; readonly value: string }>,
	key: string,
	value: string | undefined,
): void {
	if (typeof value !== "string" || value.length === 0) return;
	entries.set(key.toLowerCase(), { key, value });
}

export function buildWindowsSandboxEnvArgs(
	sourceEnv: NodeSandboxEnvironment | undefined,
	tempRoot: string,
	piSquareShimDir: string | undefined,
	options?: BuildWindowsSandboxEnvOptions,
): string[] {
	const baseEnv = sourceEnv ?? process.env;
	const toolchain =
		options?.toolchain ??
		resolveHostToolchain({
			platform: "win32",
			env: baseEnv,
			cwd: options?.cwd,
			homeDir: options?.homeDir,
			fileExists: options?.fileExists,
			realpath: options?.realpath,
			readTextFile: options?.readTextFile,
		});

	const envEntries = new Map<string, { readonly key: string; readonly value: string }>();
	for (const key of ENV_WHITELIST) {
		if (envEntries.has(key.toLowerCase())) continue;
		const matched = readSandboxEnvEntry(baseEnv, key);
		const rawValue = matched?.value;
		let value: string | undefined;
		if (key === "PATH") {
			const withPiSquare = piSquareShimDir
				? [piSquareShimDir, rawValue].filter((item): item is string => Boolean(item)).join(";")
				: rawValue;
			value = toolchain.mise?.shimsDirExists
				? appendPathEntryIfMissing(withPiSquare, toolchain.mise.shimsDir, "win32")
				: withPiSquare;
		} else if (key === "PI_SQUARE_CLI_APP_PATH") {
			value = resolvePiSquareCliAppPath(sourceEnv);
		} else {
			value = rawValue;
		}
		// PATH 使用规范键名，其余白名单键保留宿主原始大小写，避免 npm_config_* 与 NPM_CONFIG_* 互相覆盖。
		const outputKey = key === "PATH" ? "PATH" : (matched?.key ?? key);
		setCaseInsensitiveEnv(envEntries, outputKey, value);
	}

	// 将用户目录与 AppData/XDG 隔离到本次沙盒 tempRoot，避免 npm/pnpm/CLI 读写宿主 AppData 触发 EPERM。
	const sandboxHome = join(tempRoot, "home");
	setCaseInsensitiveEnv(envEntries, "USERPROFILE", sandboxHome);
	setCaseInsensitiveEnv(envEntries, "HOME", sandboxHome);
	setCaseInsensitiveEnv(envEntries, "APPDATA", join(tempRoot, "appdata", "roaming"));
	setCaseInsensitiveEnv(envEntries, "LOCALAPPDATA", join(tempRoot, "appdata", "local"));
	setCaseInsensitiveEnv(envEntries, "XDG_CONFIG_HOME", join(tempRoot, "xdg", "config"));
	setCaseInsensitiveEnv(envEntries, "XDG_DATA_HOME", join(tempRoot, "xdg", "data"));
	setCaseInsensitiveEnv(envEntries, "XDG_CACHE_HOME", join(tempRoot, "xdg", "cache"));
	setCaseInsensitiveEnv(envEntries, "XDG_STATE_HOME", join(tempRoot, "xdg", "state"));

	const toolchainEnv = buildSandboxToolchainEnv({
		platform: "win32",
		baseEnv,
		toolchain,
		allowNetwork: options?.allowNetwork ?? false,
		npmCacheDir: options?.prepared?.npmCacheDir ?? join(tempRoot, "npm-cache"),
		miseCacheDir: options?.prepared?.miseCacheDir ?? join(tempRoot, "mise-cache"),
		miseStateDir: options?.prepared?.miseStateDir ?? join(tempRoot, "mise-state"),
		miseConfigDirOverride: options?.prepared?.miseConfigDir,
		miseGlobalConfigFileOverride: options?.prepared?.miseGlobalConfigFile,
		miseTrustedConfigPathsOverride: options?.prepared?.miseTrustedConfigPaths,
	});
	for (const [key, value] of Object.entries(toolchainEnv)) {
		setCaseInsensitiveEnv(envEntries, key, value);
	}

	if (options?.prepared?.gitGlobalConfigFile && !readSandboxEnv(baseEnv, "GIT_CONFIG_GLOBAL")) {
		setCaseInsensitiveEnv(envEntries, "GIT_CONFIG_GLOBAL", options.prepared.gitGlobalConfigFile);
	}

	setCaseInsensitiveEnv(envEntries, "TEMP", tempRoot);
	setCaseInsensitiveEnv(envEntries, "TMP", tempRoot);
	setCaseInsensitiveEnv(envEntries, "PI_SQUARE_WINDOWS_SANDBOX", "1");

	const args: string[] = ["--clear-env"];
	for (const { key, value } of envEntries.values()) {
		args.push("--env", `${key}=${value}`);
	}
	return args;
}

function resolveWindowsSandboxBackend(): WindowsSandboxBackend {
	const raw = process.env.PI_SQUARE_WINDOWS_SANDBOX_BACKEND?.trim().toLowerCase();
	return raw === "auto" || raw === "elevated" || raw === "unelevated" ? raw : "auto";
}

// 隔离配置和常规配置只共享进程生命周期，不从常规路径获取工具链、用户配置、CLI shim 或备用启动器。
function bindIsolatedCommand(host: string | undefined, shell: NodeSandboxShell | undefined, root: string) {
	const system = process.env.SystemRoot;
	if (
		process.platform !== "win32" ||
		!system ||
		!isAbsolute(system) ||
		!host ||
		!shell ||
		basename(host) !== WINDOWS_SANDBOX_HOST_FILENAME ||
		!/^(pwsh|powershell)\.exe$/i.test(basename(shell.executable)) ||
		shell.commandPrefix ||
		!isAbsolute(root) ||
		dirname(root) === root
	)
		throw new Error("Invalid isolated Windows command paths");
	const paths = [host, shell.executable, root];
	const identities = paths.map((path) => {
		if (!isAbsolute(path) || realpathSync.native(path) !== path) throw new Error("Invalid Windows command boundary");
		const stat = lstatSync(path, { bigint: true });
		if (!stat.ino || !(path === root ? stat.isDirectory() : stat.isFile()))
			throw new Error("Invalid Windows command target");
		return stat;
	});
	const fixed = resolveNodeShell({ platform: "win32", customShellPath: shell.executable });
	if (fixed.args.length !== shell.args.length || fixed.args.some((arg, i) => arg !== shell.args[i]))
		throw new Error("Unexpected isolated shell arguments");
	return {
		host,
		root,
		system,
		shell: { ...fixed, commandPrefix: "" },
		verify(cwd: string) {
			const grant = getSandboxShellGrant(cwd);
			if (
				!isAbsolute(cwd) ||
				realpathSync.native(cwd) !== cwd ||
				grant?.allowWriteRoots?.length ||
				grant?.allowReadRoots?.length ||
				isPathInsideRoot(cwd, root) ||
				paths.some((path) => isPathInsideRoot(path, cwd))
			)
				throw new Error("Invalid isolated command scope");
			for (const [index, path] of paths.entries()) {
				const initial = identities[index];
				const current = lstatSync(path, { bigint: true });
				if (
					realpathSync.native(path) !== path ||
					initial.dev !== current.dev ||
					initial.ino !== current.ino ||
					initial.birthtimeNs !== current.birthtimeNs
				)
					throw new Error("Isolated Windows command scope retired");
			}
		},
	};
}

function isolatedLaunch(cwd: string, tempRoot: string, binding: ReturnType<typeof bindIsolatedCommand>) {
	const system32 = join(binding.system, "System32");
	const deny = getWindowsSensitiveDenyRoots();
	const policy: WindowsSandboxPolicy = {
		allowReadRoots: [cwd, tempRoot, system32, dirname(binding.shell.executable)],
		allowWriteRoots: [cwd, tempRoot],
		denyReadRoots: deny,
		denyWriteRoots: deny,
		tempRoot,
		allowNetwork: false,
	};
	// helper 自身也不能继承 Host 的代理和凭据；helper 状态与子命令可写的临时目录分开。
	const home = join(tempRoot, "home");
	const env = {
		SystemRoot: binding.system,
		PATH: system32,
		TEMP: tempRoot,
		TMP: tempRoot,
		TMPDIR: tempRoot,
		HOME: home,
		USERPROFILE: home,
		APPDATA: join(tempRoot, "appdata", "roaming"),
		LOCALAPPDATA: join(tempRoot, "appdata", "local"),
		PI_SQUARE_WINDOWS_SANDBOX: "1",
	};
	const envArgs = ["--clear-env", ...Object.entries(env).flatMap(([key, value]) => ["--env", `${key}=${value}`])];
	return { policy, envArgs, env };
}

async function normalLaunch(
	cwd: string,
	tempRoot: string,
	shellCommandPath: string,
	env: NodeSandboxEnvironment | undefined,
) {
	const toolchain = resolveHostToolchain({ platform: "win32", env, cwd });
	const [prepared, piSquareShimDir] = await Promise.all([
		prepareSandboxToolchainState({
			platform: "win32",
			tempRoot,
			toolchain,
			gitGlobalConfigSource: resolveGitGlobalConfig(),
			snapshotMiseConfig: true,
			snapshotGitConfig: true,
		}),
		createPiSquareCliShim(tempRoot, env),
	]);
	const policy = buildWindowsSandboxPolicy({
		cwd,
		shellCommandPath,
		tempRoot,
		grant: getSandboxShellGrant(cwd),
		env,
		toolchain,
	});
	const envArgs = buildWindowsSandboxEnvArgs(env, policy.tempRoot, piSquareShimDir, {
		cwd,
		allowNetwork: policy.allowNetwork,
		toolchain,
		prepared,
	});
	return { policy, envArgs, env: undefined };
}

export function createWindowsSandboxCommandOperations(
	sandboxHostPath?: string,
	resolveShell?: () => NodeSandboxShell,
	isolatedWindowsTempRoot?: string,
): ForegroundCommandOperations {
	const isolated =
		isolatedWindowsTempRoot !== undefined
			? bindIsolatedCommand(sandboxHostPath, resolveShell?.(), isolatedWindowsTempRoot)
			: undefined;
	const resolvedSandboxHostPath = isolated?.host ?? resolveWindowsSandboxHostPath(sandboxHostPath);
	return {
		async exec(command, cwd, { onData, signal, timeout, env, beforeSpawn }) {
			signal?.throwIfAborted();
			if (isolated) {
				if (!beforeSpawn || !timeout || !Number.isInteger(timeout) || timeout < 1 || timeout > 45)
					throw new Error("Missing isolated command permit or timeout");
				isolated.verify(cwd);
			}
			const shellCommand: NodeSandboxShell =
				isolated?.shell ?? (resolveShell ? resolveShell() : resolveNodeShell({ platform: "win32", sandbox: true }));
			const tempRoot = await mkdtemp(join(isolated?.root ?? tmpdir(), "pi-square-windows-sandbox-"));
			try {
				const launch = isolated
					? isolatedLaunch(cwd, tempRoot, isolated)
					: await normalLaunch(cwd, tempRoot, shellCommand.executable, env);
				const { policy, envArgs } = launch;
				const args = [
					"--backend",
					...(isolated
						? ["elevated", "--codex-home", join(isolated.root, "sandbox-state")]
						: [resolveWindowsSandboxBackend()]),
					"--policy",
					"workspace-write",
					"--policy-cwd",
					cwd,
					"--cwd",
					cwd,
					"--temp-root",
					policy.tempRoot,
					"--network",
					policy.allowNetwork ? "default" : "none",
					...envArgs,
				];
				for (const root of policy.allowReadRoots) args.push("--read-root", root);
				for (const root of policy.allowWriteRoots) args.push("--write-root", root);
				for (const root of policy.denyReadRoots) args.push("--deny-read-path", root);
				for (const root of policy.denyWriteRoots) args.push("--deny-write-path", root);
				if (typeof timeout === "number" && timeout > 0) {
					args.push("--timeout-ms", String(Math.max(1, Math.floor(timeout * 1000))));
				}
				const resolvedCommand = prependCommandPrefixes(command, [
					shellCommand.commandPrefix ?? getNodeShellCommandPrefix(shellCommand.executable, "win32"),
				]);
				args.push("--", shellCommand.executable, ...shellCommand.args, resolvedCommand);
				return await new Promise<{ exitCode: number | null }>((resolve, reject) => {
					signal?.throwIfAborted();
					beforeSpawn?.();
					signal?.throwIfAborted();
					isolated?.verify(cwd);
					const child = spawn(resolvedSandboxHostPath, args, {
						cwd,
						stdio: ["ignore", "pipe", "pipe"],
						...(launch.env && { env: launch.env }),
					});
					child.stdout?.on("data", onData);
					child.stderr?.on("data", onData);

					const onAbort = () => child.kill();
					if (signal?.aborted) onAbort();
					else signal?.addEventListener("abort", onAbort, { once: true });
					child.on("error", (error) => {
						signal?.removeEventListener("abort", onAbort);
						reject(error);
					});
					child.on("close", (code) => {
						signal?.removeEventListener("abort", onAbort);
						if (signal?.aborted) return reject(new Error("aborted"));
						if (code === 192 && typeof timeout === "number" && timeout > 0) {
							return reject(new Error(`timeout:${timeout}`));
						}
						resolve({ exitCode: code });
					});
				});
			} finally {
				await rm(tempRoot, { recursive: true, force: true }).catch((error: unknown) => {
					console.warn("Failed to remove sandbox temporary directory.", error);
				});
			}
		},
	};
}
