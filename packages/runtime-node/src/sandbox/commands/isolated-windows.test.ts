import type * as childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { createNodeSandboxHost, type NodeSandboxHostOptions } from "../node-sandbox-host.js";

const launches = vi.hoisted(() => [] as { file: string; args: string[]; options: childProcess.SpawnOptions }[]);
vi.mock("node:child_process", async (original) => ({
	...(await original<typeof childProcess>()),
	spawn(file: string, args: string[], options: childProcess.SpawnOptions) {
		launches.push({ file, args, options });
		const child = new EventEmitter();
		queueMicrotask(() => child.emit("close", 0));
		return child;
	},
}));

async function fixture() {
	const base = resolve(import.meta.dirname, "../../../../../.tmp/pi-square/isolated");
	await mkdir(base, { recursive: true });
	const root = await realpath(await mkdtemp(join(base, "mock-")));
	onTestFinished(async () => {
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
		launches.length = 0;
		await rm(root, { recursive: true, force: true });
	});
	const cwd = join(root, "project"),
		temp = join(root, "private"),
		binaries = join(root, "bin"),
		system = join(root, "Windows");
	await Promise.all([cwd, temp, binaries, system].map((dir) => mkdir(dir)));
	const helper = join(binaries, "pi-square-windows-sandbox-host.exe");
	const executable = join(binaries, "pwsh.exe");
	await Promise.all([helper, executable].map((file) => writeFile(file, "mock")));
	if (process.platform !== "win32") vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
	vi.stubEnv("SystemRoot", system);
	vi.stubEnv("PI_SQUARE_WINDOWS_SANDBOX_HOST_PATH", helper);
	vi.stubEnv("PI_SQUARE_WINDOWS_SANDBOX_BACKEND", "unelevated");
	vi.stubEnv("PI_SQUARE_CLI_APP_PATH", helper);
	vi.stubEnv("NPM_CONFIG_CACHE", join(root, "outside-cache"));
	vi.stubEnv("HTTPS_PROXY", "synthetic-proxy");
	// 缺失系统临时环境时，只允许显式的组私有目录。
	for (const key of ["TEMP", "TMP", "TMPDIR"]) vi.stubEnv(key, undefined);
	const options: NodeSandboxHostOptions = {
		platform: "win32",
		windowsSandboxHostPath: helper,
		isolatedWindowsCommand: true,
		isolatedWindowsTempRoot: temp,
		resolveShell: () => ({
			executable,
			args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"],
			commandPrefix: "",
		}),
	};
	const execOptions = {
		timeout: 12,
		onData: () => {},
		beforeSpawn: () => {},
		env: {
			PATH: "host-path",
			HTTP_PROXY: "proxy-input",
			SCOOP: "host-scoop",
			npm_config_prefix: join(root, "outside-prefix"),
		},
	};
	return { cwd, root, temp, system, helper, executable, options, execOptions };
}

it("仅受信 Windows 路径可声明隔离证明，每次调用使用私有临时根且只开放工作区和本次临时目录", async () => {
	const { cwd, temp, system, helper, executable, options, execOptions } = await fixture();
	const host = createNodeSandboxHost(options)!;
	expect(host.isolatedWindowsCommand).toBe(true);
	const command = "mock isolated command";
	for (let i = 0; i < 2; i++)
		await expect(host.commandOperations.exec(command, cwd, execOptions)).resolves.toEqual({ exitCode: 0 });
	expect(launches).toHaveLength(2);
	const roots = new Set<string>();
	for (const launch of launches) {
		const { file, args, options: spawnOptions } = launch;
		const values = (key: string) => args.flatMap((arg, i) => (arg === key ? [args[i + 1]] : []));
		expect(file).toBe(helper);
		expect(values("--backend")).toEqual(["elevated"]);
		expect(values("--network")).toEqual(["none"]);
		expect(values("--timeout-ms")).toEqual(["12000"]);
		expect(values("--cwd")).toEqual([cwd]);
		expect(values("--codex-home")).toEqual([join(temp, "sandbox-state")]);
		const [scratch] = values("--temp-root");
		roots.add(scratch);
		expect(scratch.startsWith(join(temp, "pi-square-windows-sandbox-"))).toBe(true);
		expect(values("--write-root")).toEqual([cwd, scratch]);
		expect(values("--read-root")).toEqual([cwd, scratch, join(system, "System32"), dirname(executable)]);
		expect(values("--deny-read-path").length).toBeGreaterThan(0);
		expect(values("--deny-write-path")).toEqual(values("--deny-read-path"));
		expect(args).toContain("--clear-env");
		expect(values("--env")).toEqual(
			expect.arrayContaining([
				`PATH=${join(system, "System32")}`,
				`TEMP=${scratch}`,
				`TMP=${scratch}`,
				`TMPDIR=${scratch}`,
				`HOME=${join(scratch, "home")}`,
			]),
		);
		expect(spawnOptions.env).toMatchObject({
			SystemRoot: system,
			PATH: join(system, "System32"),
			TEMP: scratch,
			TMP: scratch,
			TMPDIR: scratch,
		});
		expect(JSON.stringify(launch)).not.toMatch(
			/host-path|proxy-input|synthetic-proxy|host-scoop|outside-cache|outside-prefix|MISE_|GIT_CONFIG_|PI_SQUARE_CLI_APP_PATH/,
		);
		expect(args.slice(args.indexOf("--"))).toEqual([
			"--",
			executable,
			"-NoLogo",
			"-NoProfile",
			"-NonInteractive",
			"-Command",
			command,
		]);
	}
	expect(roots.size).toBe(2);
	expect(await readdir(temp)).toEqual([]);
});

it("隔离模式拒绝候选回退、非 Windows、缺失临时根、注入启动器和不受信 Shell 参数", async () => {
	const { options, root, executable } = await fixture();
	const injected = {
		async exec() {
			return { exitCode: 0 };
		},
	};
	expect(
		createNodeSandboxHost({ platform: "win32", commandOperations: injected })?.isolatedWindowsCommand,
	).toBeUndefined();
	for (const override of [
		{ windowsSandboxHostPath: undefined },
		{ windowsSandboxHostPath: join(root, "missing.exe") },
		{ platform: "linux" as const },
		{ isolatedWindowsTempRoot: undefined },
		{ isolatedWindowsTempRoot: "." },
		{ isolatedWindowsCommand: undefined },
		{ commandOperations: injected },
		{ resolveShell: undefined },
		{ resolveShell: () => ({ executable, args: ["-Command"] }) },
	])
		expect(() => createNodeSandboxHost({ ...options, ...override })).toThrow();
	expect(launches).toEqual([]);
});

it("附加授权、启动前撤权或组私有目录被换走，均不产生进程或遗留本轮目录", async () => {
	const { options, execOptions, root, cwd, temp } = await fixture();
	const host = createNodeSandboxHost(options)!;
	expect(host.isolatedWindowsCommand).toBe(true);
	const exec = () => host.commandOperations.exec("mock", cwd, execOptions);
	for (const override of [{ beforeSpawn: undefined }, { timeout: undefined }, { timeout: 46 }, { timeout: 0 }]) {
		await expect(host.commandOperations.exec("mock", cwd, { ...execOptions, ...override })).rejects.toThrow();
	}
	const controller = new AbortController();
	const pending = host.commandOperations.exec("mock", cwd, { ...execOptions, signal: controller.signal });
	controller.abort();
	await expect(pending).rejects.toBe(controller.signal.reason);
	await expect(
		host.runWithShellGrant(cwd, { allowWriteRoots: [root], allowReadRoots: [root] }, exec),
	).rejects.toThrow();
	await expect(
		host.commandOperations.exec("mock", cwd, {
			...execOptions,
			beforeSpawn() {
				throw new Error("revoked");
			},
		}),
	).rejects.toThrow("revoked");
	expect(await readdir(temp)).toEqual([]);
	await rename(temp, join(root, "retired"));
	await mkdir(temp);
	await expect(exec()).rejects.toThrow();
	expect(launches).toEqual([]);
	expect(await readdir(temp)).toEqual([]);
});
