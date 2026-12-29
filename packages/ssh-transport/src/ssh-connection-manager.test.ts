import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { SshTransportError } from "./errors.js";
import type { SshProcessInvocation, SshProcessResult } from "./process-runner.js";
import { SshConnectionManager } from "./ssh-connection-manager.js";
import type { SshHost } from "./ssh-host.js";
import { WslConnection } from "./wsl-connection.js";

const host: SshHost = { id: "build", label: "Build", target: "build.invalid", source: "manual" };
const ok = (body = "Linux\nx86_64\n"): SshProcessResult => ({
	exitCode: 0,
	stdout: Buffer.from(body),
	stderr: "",
	aborted: false,
});

function unexpected(): never {
	throw new Error("Unexpected SSH command");
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { resolve, promise };
}

describe("连接绑定与代次", () => {
	it("签发认证环境后再核验目标，禁止把新机凭据交给已更换的目标", () => {
		let current = host;
		const manager = new SshConnectionManager({
			resolveHost: () => current,
			resolveEnv: () => {
				current = { ...host, target: "other.invalid" };
				return { PI_SQUARE_GIT_SSH_TOKEN: "synthetic" };
			},
			runner: { run: unexpected },
		});
		expect(() => manager.connection(host.id)).toThrow(SshTransportError);
	});

	it("同一代倒序返回的探测不覆盖平台缓存", async () => {
		const pending = deferred<SshProcessResult>();
		let first = true;
		const manager = new SshConnectionManager({
			resolveHost: () => host,
			runner: {
				async run() {
					if (!first) return ok();
					first = false;
					return pending.promise;
				},
			},
		});
		const oldProbe = manager.probe(host.id);
		expect(await manager.probe(host.id)).toBe("connected");
		pending.resolve(ok("Darwin\narm64\n"));
		expect(await oldProbe).toBe("unverifiable");
		expect(await manager.connection(host.id).probePlatform()).toMatchObject({ os: "Linux" });
	});
	it("同代复用，失效和另一宿主分别取得独立 ControlPath 与 askpass", async () => {
		const calls: SshProcessInvocation[] = [];
		let generation = 0;
		const create = () =>
			new SshConnectionManager({
				controlDirectory: "/test",
				resolveHost: () => ({ ...host }),
				resolveEnv: () => ({ PI_SQUARE_GIT_SSH_TOKEN: `synthetic-${++generation}` }),
				runner: {
					async run(request) {
						calls.push(request);
						return ok();
					},
				},
			});
		const manager = create();
		const original = manager.connection(host.id);
		await original.probePlatform();
		await manager.connection(host.id).forwardPort(8010, 8020);
		manager.invalidate(host.id);
		await manager.connection(host.id).probePlatform();
		await create().connection(host.id).probePlatform();
		const commands = calls.filter((call) => !call.argv.includes("exit"));
		const paths = commands.map(({ argv }) => argv.find((arg) => arg.startsWith("ControlPath=")));
		expect(paths[0]).toMatch(/^ControlPath=\/test\//);
		expect(paths[1]).toBe(paths[0]);
		expect(new Set(paths).size).toBe(3);
		expect(commands.map(({ env }) => env?.PI_SQUARE_GIT_SSH_TOKEN)).toEqual([
			"synthetic-1",
			"synthetic-1",
			"synthetic-2",
			"synthetic-3",
		]);
		await expect(original.probePlatform()).rejects.toBeInstanceOf(SshTransportError);
		await expect(original.writeFile("/tmp/x", Buffer.from("x"))).rejects.toBeInstanceOf(SshTransportError);
		expect(calls.filter((call) => call.argv.includes("exit"))).toMatchObject([
			{ argv: expect.arrayContaining([paths[0], "-O", "exit"]) },
		]);
	});

	it.each([{ target: "other.invalid" }, { port: 2222 }, { credentialRef: "new" }, { id: "other" }])(
		"同 ID 配置变化先拒绝，不把调用投向原机或新机：%o",
		async (change) => {
			const current = { ...host };
			const sent: string[] = [];
			const run = async ({ argv }: SshProcessInvocation) => {
				sent.push(argv.join(" "));
				return ok();
			};
			const manager = new SshConnectionManager({ resolveHost: () => current, runner: { run } });
			const original = manager.connection(host.id);
			Object.assign(current, change);
			expect(() => manager.connection(host.id)).toThrow(SshTransportError);
			expect(original.host).toEqual(host);
			await expect(original.readFile("/test")).rejects.toBeInstanceOf(SshTransportError);
			if (current.id === host.id) expect(manager.connection(host.id).host).toEqual(current);
			else expect(() => manager.connection(host.id)).toThrow(SshTransportError);
			expect(sent).toEqual([]);
		},
	);

	it("换机或认证环境初始化失败都撤销本代口令通道", () => {
		let current = host;
		const signals: AbortSignal[] = [];
		const manager = new SshConnectionManager({
			resolveHost: () => current,
			runner: { run: unexpected },
			resolveEnv: (_id, lifetime) => {
				signals.push(lifetime);
				if (signals.length === 2) throw new Error("channel failed");
				return {};
			},
		});
		manager.connection(host.id);
		current = { ...host, target: "other.invalid" };
		expect(() => manager.connection(host.id)).toThrow(SshTransportError);
		expect(signals[0].aborted).toBe(true);
		expect(() => manager.connection(host.id)).toThrow("channel failed");
		expect(signals[1].aborted).toBe(true);
	});

	it("WSL 换发行版或删除登记使旧句柄失效，不使用 SSH 凭据", async () => {
		let current: SshHost | undefined = { ...host, kind: "wsl", target: "Distro1" };
		const credentials: string[] = [];
		const manager = new SshConnectionManager({
			resolveHost: () => current,
			resolveEnv: (id) => {
				credentials.push(id);
				return undefined;
			},
			runner: { run: unexpected },
		});
		const first = manager.connection(host.id);
		current = { ...current, target: "Distro2" };
		expect(() => manager.connection(host.id)).toThrow(SshTransportError);
		await expect(first.forwardPort(8000, 8000)).rejects.toBeInstanceOf(SshTransportError);
		const second = manager.connection(host.id);
		expect(second).toBeInstanceOf(WslConnection);
		expect(second.host).toMatchObject({ distro: "Distro2" });
		current = undefined;
		expect(() => manager.connection(host.id)).toThrow(SshTransportError);
		await expect(second.forwardPort(8000, 8000)).rejects.toBeInstanceOf(SshTransportError);
		expect(credentials).toEqual([]);
	});

	it.each([true, false])("迟到探测不能覆盖最新结果（换代=%s）", async (invalidate) => {
		const pending = deferred<SshProcessResult>();
		const requests: SshProcessInvocation[] = [];
		const statuses: string[] = [];
		const manager = new SshConnectionManager({
			resolveHost: () => host,
			onStatusChanged: (_, status) => statuses.push(status),
			runner: {
				async run(request) {
					requests.push(request);
					return requests.length === 1 ? pending.promise : ok();
				},
			},
		});
		const oldProbe = manager.probe(host.id);
		if (invalidate) manager.invalidate(host.id);
		expect(await manager.probe(host.id)).toBe("connected");
		pending.resolve({ ...ok(), exitCode: 255 });
		expect(await oldProbe).toBe("unverifiable");
		expect(manager.getStatus(host.id)).toBe("connected");
		expect(statuses.at(-1)).toBe("connected");
		if (invalidate) expect(requests[0].signal?.aborted).toBe(true);
	});

	it("探测中登记已变更，成功回执也不代表新目标已连接", async () => {
		let current = host;
		const manager = new SshConnectionManager({
			resolveHost: () => current,
			runner: {
				async run() {
					current = { ...host, target: "other.invalid" };
					return ok();
				},
			},
		});
		expect(await manager.probe(host.id)).toBe("unverifiable");
		expect(manager.getStatus(host.id)).toBe("disconnected");
	});

	it("断连终止旧命令等待，不交付迟到输出、不重发或向新机补发清理命令", async () => {
		const pending = deferred<SshProcessResult>();
		const sent = deferred<SshProcessInvocation>();
		const commands: (string | undefined)[] = [];
		const run = async (request: SshProcessInvocation) => {
			const command = request.argv.at(-1);
			commands.push(command);
			if (command?.includes("uname")) return ok();
			sent.resolve(request);
			return pending.promise;
		};
		const manager = new SshConnectionManager({ resolveHost: () => host, runner: { run } });
		const output: Uint8Array[] = [];
		const result = manager.connection(host.id).exec("echo example", { onStdout: (bytes) => output.push(bytes) });
		const request = await sent.promise;
		manager.invalidate(host.id);
		request.onStdout?.(Buffer.from("late"));
		pending.resolve(ok("late"));
		await expect(result).rejects.toMatchObject({ verdict: "unverifiable" });
		expect(request.signal?.aborted).toBe(true);
		expect(output).toEqual([]);
		expect(commands).toEqual([expect.stringContaining("uname"), expect.stringContaining("echo example")]);
	});

	it.each([true, false])("失效时关闭 helper，拒收迟到响应（握手完成=%s）", async (ready) => {
		const digest = createHash("sha256")
			.update(await readFile(import.meta.filename))
			.digest("hex");
		const hello = deferred<() => void>();
		const closed: string[] = [];
		const requests: string[] = [];
		const manager = new SshConnectionManager({
			resolveHost: () => host,
			helper: { resolveBinary: () => import.meta.filename },
			runner: {
				async run({ argv }) {
					const cmd = String(argv.at(-1));
					return ok(cmd.includes("uname") ? "Linux\nx86_64\n" : cmd.includes("sha256sum") ? digest : "/home/test");
				},
				open({ onStdout }) {
					return {
						write(data) {
							const { id, method } = JSON.parse(new TextDecoder().decode(data));
							requests.push(method);
							if (method === "pty.open") {
								onStdout(Buffer.from(`${JSON.stringify({ id, result: { id: "terminal" } })}\n`));
								return;
							}
							const result = { product: "pi-square", protocolVersion: "1.1.0" };
							hello.resolve(() => onStdout(Buffer.from(`${JSON.stringify({ id, result })}\n`)));
						},
						end: () => closed.push("stdin"),
						kill: () => closed.push("process"),
						exited: new Promise(() => {}),
					};
				},
			},
		});
		const connection = manager.connection(host.id);
		const pending = connection.helper();
		const reply = await hello.promise;
		if (ready) reply();
		const client = ready ? await pending : undefined;
		const exits: (number | null)[] = [];
		if (ready) {
			const pty = await connection.openPty({ cwd: "/synthetic", cols: 80, rows: 24 });
			pty.onExit(({ exitCode }) => exits.push(exitCode));
		}
		const read = client?.call("fs.readFile", { path: "/test" });
		manager.invalidate(host.id);
		manager.invalidate(host.id);
		if (!ready) reply();
		if (ready) {
			expect(client?.isClosed).toBe(true);
			await expect(read).rejects.toMatchObject({ verdict: "unverifiable" });
			expect(exits).toEqual([null]);
		} else await expect(pending).rejects.toBeInstanceOf(SshTransportError);
		expect(closed.sort()).toEqual(["process", "stdin"]);
		expect(requests).toEqual(ready ? ["hello", "pty.open", "fs.readFile"] : ["hello"]);
		await expect(connection.helper()).rejects.toBeInstanceOf(SshTransportError);
	});
});
