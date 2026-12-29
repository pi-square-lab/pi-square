import { spawnSync } from "node:child_process";
import {
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { HELPER_PROTOCOL_VERSION, isCompatibleHelperVersion } from "./helper-client.js";
import { SshConnection } from "./ssh-connection.js";
import type { SshHost } from "./ssh-host.js";
import { resolveWindowsLoopbackShellPath, toLoopbackRemotePath, unwrapLoginShellCommand } from "./testing.js";

function localShell() {
	if (process.platform !== "win32") return "/bin/sh";
	const paths = spawnSync("where.exe", ["git.exe"], { encoding: "utf8" });
	const shell = resolveWindowsLoopbackShellPath({
		gitPaths: (paths.stdout ?? "").split(/\r?\n/).filter(Boolean),
		env: {},
	});
	if (!shell) throw new Error("Missing Git for Windows POSIX shell");
	return shell;
}

const shell = localShell();

const product = { product: "pi-square", protocolVersion: "1.1.0" };
const payload = Buffer.from('#!/bin/sh\n[ -z "$PI_SQUARE_HELPER_STATE_DIR" ] || exit 1\nprintf verified\n');

// 只在仓内临时目录解析部署脚本。模拟端仅识别合成的短标记，绝不调用 ssh 或 Go。
function fixture() {
	const root = realpathSync(mkdtempSync(join(import.meta.dirname, ".helper-")));
	onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	const original = join(root, "bundle", "pi-square-ssh-helper");
	const home = join(root, "test's home");
	const cache = join(home, ".cache");
	const directory = join(cache, "pi-square", "helper", HELPER_PROTOCOL_VERSION);
	const file = join(directory, "pi-square-ssh-helper");
	mkdirSync(dirname(original));
	mkdirSync(home, { mode: 0o700 });
	writeFileSync(original, payload, { mode: 0o700 });
	const state = {
		local: original,
		home: toLoopbackRemotePath(home),
		hello: product as unknown,
		starts: [] as string[],
		uploads: [] as Uint8Array[],
		closed: 0,
		errors: [] as string[],
		beforeOpen: () => {},
		beforeUpload: () => {},
		truncate: false,
	};
	function script(command: string, input?: Uint8Array) {
		const result = spawnSync(shell, ["-c", command], {
			cwd: root,
			input,
			timeout: 5000,
			env: {
				SystemRoot: process.env.SystemRoot,
				PATH: process.env.PATH,
				HOME: state.home,
				SHELL: "/bin/sh",
				TMPDIR: toLoopbackRemotePath(root),
				PI_SQUARE_HELPER_STATE_DIR: "/not-the-selected-root",
			},
		});
		if (result.error) throw result.error;
		return { stdout: result.stdout, stderr: result.stderr.toString(), exitCode: result.status, aborted: false };
	}
	const host: SshHost = { id: "sample", label: "sample", target: "sample", source: "manual" };
	const connection = new SshConnection(host, {
		helper: {
			resolveBinary: () => state.local,
			handshakeTimeoutMs: 30,
			onDiagnostic: (reason) => state.errors.push(reason),
		},
		runner: {
			async run({ argv, stdin, onStdout }) {
				const command = unwrapLoginShellCommand(String(argv.at(-1)));
				const ok = (value: string) => ({ stdout: Buffer.from(value), stderr: "", exitCode: 0, aborted: false });
				if (command.startsWith("uname"))
					return ok(process.platform === "darwin" ? "Darwin\narm64\n" : "Linux\nx86_64\n");
				if (command.startsWith("printf %s")) return ok(state.home);
				if (command.startsWith("cat --")) return ok("fallback");
				if (command.includes(" -l -c ")) throw new Error("Unexpected login shell");
				if (stdin) {
					state.beforeUpload();
					state.uploads.push(stdin);
				}
				const result = script(String(argv.at(-1)), state.truncate ? stdin?.subarray(0, 7) : stdin);
				onStdout?.(result.stdout);
				return result;
			},
			open({ argv, onStdout }) {
				state.beforeOpen();
				const result = script(String(argv.at(-1)));
				if (result.exitCode !== 0) throw new Error(`launch refused: ${result.stderr}`);
				state.starts.push(result.stdout.toString());
				return {
					write(bytes) {
						const { id, method } = JSON.parse(Buffer.from(bytes).toString());
						if (method === "hello" && state.hello === undefined) return;
						const result = method === "hello" ? state.hello : { data: Buffer.from("helper").toString("base64") };
						onStdout(Buffer.from(`${JSON.stringify({ id, result })}\n`));
					},
					end() {
						state.closed++;
					},
					kill() {
						state.closed++;
					},
					exited: new Promise(() => {}),
				};
			},
		},
	});
	function installed(data = payload) {
		mkdirSync(directory, { recursive: true, mode: 0o700 });
		writeFileSync(file, data, { mode: 0o700 });
	}
	return { root, file, home, cache, state, directory, connection, installed, original };
}

it("首次独占发布，重连仅复核随包字节，断连后的单次身份失败不封死通道", async () => {
	const { connection, state, directory, file } = fixture();
	const first = await connection.helper();
	expect(first, state.errors.join("\n")).toBeDefined();
	expect(readFileSync(file)).toEqual(payload);
	expect(readdirSync(directory)).toEqual(["pi-square-ssh-helper"]);
	first?.close();
	state.hello = { ...product, product: "tengen" };
	expect(await connection.helper()).toBeUndefined();
	expect(Buffer.from(await connection.readFile("/sample")).toString()).toBe("fallback");
	state.hello = product;
	const [client, concurrent] = await Promise.all([connection.helper(), connection.helper()]);
	expect(client?.isClosed).toBe(false);
	expect(concurrent).toBe(client);
	expect(Buffer.from(await connection.readFile("/sample")).toString()).toBe("helper");
	client?.close();
	expect(state.starts).toEqual(["verified", "verified", "verified"]);
	expect(state.uploads).toEqual([payload]);
});

it.each([
	{ protocolVersion: "1.1.0" },
	{ ...product, product: "tengen2" },
	{ ...product, protocolVersion: "1.1.1" },
	null,
	undefined,
])("拒绝无效或超时的 hello %j，并收回通道", async (hello) => {
	const { connection, state, installed } = fixture();
	installed();
	state.hello = hello;
	expect(await connection.helper()).toBeUndefined();
	expect(state.starts).toEqual(["verified"]);
	expect(state.closed).toBe(1);
});

it.each(["1.0.0", "1.1.1", "1.1.0-beta", "1.1.0 ", "1"])("不得仅按主版本接纳 %s", (version) => {
	expect(isCompatibleHelperVersion(version)).toBe(false);
});

it.each([".tengen", "Tengen2", ".TengenData", "other/../test", "not\nhome"])(
	"拒绝旧根或非规范 HOME：%s",
	async (suffix) => {
		const { connection, state, home } = fixture();
		state.home += `/${suffix}`;
		expect(await connection.helper()).toBeUndefined();
		expect(state.uploads).toEqual([]);
		expect(readdirSync(home)).toEqual([]);
	},
);

it.each([
	"local-link",
	"local-parent",
	"local-old",
	"remote-link",
	"remote-home",
	"remote-parent",
	"foreign",
	"occupied",
])("安装前拒绝 %s，未修改已有文件或启动程序", async (kind) => {
	const { root, original, connection, state, cache, file, directory, installed } = fixture();
	const other = join(root, "other");
	if (kind === "local-link") linkSync(original, other);
	if (kind === "local-parent") {
		symlinkSync(dirname(original), other, "junction");
		state.local = join(other, "pi-square-ssh-helper");
	}
	if (kind === "local-old") {
		mkdirSync(join(root, ".tengen2"));
		state.local = join(root, ".tengen2", "pi-square-ssh-helper");
		writeFileSync(state.local, payload);
	}
	if (kind === "remote-home") {
		const base = join(root, "base");
		mkdirSync(join(base, "home"), { recursive: true, mode: 0o700 });
		symlinkSync(base, other, "junction");
		state.home = toLoopbackRemotePath(join(other, "home"));
	}
	if (kind === "remote-link") {
		installed();
		linkSync(file, other);
	}
	if (kind === "remote-parent") {
		mkdirSync(other);
		symlinkSync(other, cache, "junction");
	}
	if (kind === "foreign") installed(Buffer.from("foreign"));
	if (kind === "occupied") {
		mkdirSync(directory, { recursive: true });
		writeFileSync(join(directory, ".foreign"), "occupied");
	}
	expect(await connection.helper()).toBeUndefined();
	expect(state.uploads).toEqual([]);
	expect(state.starts).toEqual([]);
	if (kind === "remote-parent") expect(readdirSync(other)).toEqual([]);
	if (kind === "foreign") expect(readFileSync(file, "utf8")).toBe("foreign");
});

it("上传竞态与不完整数据都不占用目标", async () => {
	const race = fixture();
	race.state.beforeUpload = () => race.installed(Buffer.from("already here"));
	expect(await race.connection.helper()).toBeUndefined();
	expect(readFileSync(race.file, "utf8")).toBe("already here");
	const torn = fixture();
	torn.state.truncate = true;
	expect(await torn.connection.helper()).toBeUndefined();
	expect(existsSync(torn.file)).toBe(false);
	expect(torn.state.starts).toEqual([]);
});

it("预检之后被替换，启动脚本仍须在 serve 前重新校验字节", async () => {
	const { connection, installed, state } = fixture();
	installed();
	state.beforeOpen = () => installed(Buffer.from("#!/bin/sh\nprintf unexpected\n"));
	expect(await connection.helper()).toBeUndefined();
	expect(state.starts).toEqual([]);
});
