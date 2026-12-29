import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { describe, expect, it } from "vitest";
import {
	buildListListeningPortsCommand,
	buildProcessInfoCommand,
	buildTerminateProcessCommand,
	fromHelperListener,
	isSensitiveListenerPort,
	PROCESS_STILL_ALIVE_EXIT_CODE,
	parseProcessInfo,
	parseRemoteListeners,
	selectForwardablePorts,
} from "./remote-listeners.js";
import { resolveWindowsLoopbackShellPath } from "./testing.js";

function loopbackShell() {
	if (process.platform !== "win32") return "/bin/sh";
	const git = spawnSync("where.exe", ["git.exe"], { encoding: "utf8" });
	if (git.error) throw git.error;
	const path = resolveWindowsLoopbackShellPath({ gitPaths: git.stdout.split(/\r?\n/).filter(Boolean) });
	if (!path) throw new Error("Git for Windows sh.exe is required for loopback tests");
	return path;
}

const shell = loopbackShell();
function runScript(script: string) {
	const result = spawnSync(shell, ["-c", script], {
		encoding: "utf8",
		env: { ...process.env, BASH_ENV: "", ENV: "" },
	});
	if (result.error) throw result.error;
	if (result.status === null) throw new Error(`Shell exited without a status: ${result.signal}`);
	return result;
}

describe("远端 LISTEN 端口的扫描命令", () => {
	it("Linux 上按 ss → netstat → lsof 退让，并把选中的工具名打在第一行", () => {
		const command = buildListListeningPortsCommand("gnu");
		expect(command).toContain("if command -v ss");
		expect(command).toContain("elif command -v netstat");
		expect(command).toContain("elif command -v lsof");
		expect(command.indexOf("ss -ltnp")).toBeLessThan(command.indexOf("netstat -ltnp"));
		expect(command).toContain("@pi-square-listeners ss");
		expect(command).toContain("@pi-square-listeners none");
	});

	it("macOS 只用 lsof：那里的 netstat 是第四种格式，不进降级链", () => {
		const command = buildListListeningPortsCommand("bsd");
		expect(command).toContain("lsof -nP -iTCP -sTCP:LISTEN");
		expect(command).not.toContain("netstat");
	});
});

describe("解析三种工具的输出", () => {
	it("读 ss 的输出，带上进程名与 pid", () => {
		const output = [
			"@pi-square-listeners ss",
			"State  Recv-Q Send-Q Local Address:Port  Peer Address:Port Process",
			'LISTEN 0      511          0.0.0.0:3000       0.0.0.0:*     users:(("node",pid=1234,fd=23))',
			'LISTEN 0      4096            [::]:22            [::]:*     users:(("sshd",pid=800,fd=4))',
			'ESTAB  0      0        127.0.0.1:5432    127.0.0.1:41234   users:(("postgres",pid=9,fd=1))',
		].join("\n");

		const scan = parseRemoteListeners(output);

		expect(scan.tool).toBe("ss");
		expect(scan.ports).toEqual([
			{ port: 3000, address: "0.0.0.0", processName: "node", pid: 1234 },
			{ port: 22, address: "::", processName: "sshd", pid: 800 },
		]);
	});

	it("busybox 的 ss 没有进程那一列，端口照样读得出来", () => {
		const output = [
			"@pi-square-listeners ss",
			"State      Recv-Q Send-Q  Local Address:Port    Peer Address:Port",
			"LISTEN     0      0             0.0.0.0:5173          0.0.0.0:*",
			"LISTEN     0      0                   *:8080                *:*",
		].join("\n");

		const scan = parseRemoteListeners(output);

		expect(scan.ports).toEqual([
			{ port: 5173, address: "0.0.0.0", processName: undefined, pid: undefined },
			{ port: 8080, address: "*", processName: undefined, pid: undefined },
		]);
	});

	it("读 netstat 的输出，IPv6 的 `:::22` 与无权限时的 `-` 都不出错", () => {
		const output = [
			"@pi-square-listeners netstat",
			"Active Internet connections (only servers)",
			"Proto Recv-Q Send-Q Local Address    Foreign Address  State    PID/Program name",
			"tcp        0      0 127.0.0.1:3000   0.0.0.0:*        LISTEN   1234/node",
			"tcp6       0      0 :::22            :::*             LISTEN   -",
			"udp        0      0 0.0.0.0:68       0.0.0.0:*                 700/dhclient",
		].join("\n");

		const scan = parseRemoteListeners(output);

		expect(scan.tool).toBe("netstat");
		expect(scan.ports).toEqual([
			{ port: 3000, address: "127.0.0.1", processName: "node", pid: 1234 },
			{ port: 22, address: "::", processName: undefined, pid: undefined },
		]);
	});

	it("读 lsof 的输出", () => {
		const output = [
			"@pi-square-listeners lsof",
			"COMMAND   PID USER   FD   TYPE             DEVICE SIZE/OFF NODE NAME",
			"node    1234   me   23u  IPv4 0x9a1b2c3d4e5f6071      0t0  TCP 127.0.0.1:3000 (LISTEN)",
			"rapportd 456   me    4u  IPv6 0x9a1b2c3d4e5f6072      0t0  TCP *:49152 (LISTEN)",
			"node    1234   me   25u  IPv4 0x9a1b2c3d4e5f6073      0t0  TCP 127.0.0.1:55001->127.0.0.1:3000 (ESTABLISHED)",
		].join("\n");

		const scan = parseRemoteListeners(output);

		expect(scan.tool).toBe("lsof");
		expect(scan.ports).toEqual([
			{ port: 3000, address: "127.0.0.1", processName: "node", pid: 1234 },
			{ port: 49152, address: "*", processName: "rapportd", pid: 456 },
		]);
	});

	it("远端一个工具都没有时如实报告 none，不伪装成「扫到 0 个端口」", () => {
		expect(parseRemoteListeners("@pi-square-listeners none\n")).toEqual({ tool: "none", ports: [] });
		expect(parseRemoteListeners("")).toEqual({ tool: "none", ports: [] });
	});
});

describe("整理成可以摆给用户的候选清单", () => {
	it("滤掉转不过去的地址、按端口去重、排除指定端口", () => {
		const ports = selectForwardablePorts(
			[
				{ port: 3000, address: "10.0.0.5" },
				{ port: 5173, address: "0.0.0.0" },
				{ port: 5173, address: "::", processName: "vite" },
				{ port: 22, address: "0.0.0.0", processName: "sshd" },
				{ port: 8080, address: "127.0.0.1", processName: "api" },
				{ port: 4000, address: "::1", processName: "docs" },
			],
			{ excludePorts: [22] },
		);

		expect(ports).toEqual([
			{ port: 4000, address: "::1", processName: "docs" },
			{ port: 5173, address: "::", processName: "vite" },
			{ port: 8080, address: "127.0.0.1", processName: "api" },
		]);
	});
});

describe("helper 的线上格式", () => {
	it("进程名在 helper 那边叫 process，要换成 processName", () => {
		expect(fromHelperListener({ port: 3000, address: "127.0.0.1", process: "node", pid: 42 })).toMatchObject({
			port: 3000,
			address: "127.0.0.1",
			processName: "node",
			pid: 42,
		});
	});

	it("别人的进程读不到 pid 与进程名时两项都留空", () => {
		expect(fromHelperListener({ port: 22, address: "0.0.0.0" })).toEqual({
			port: 22,
			address: "0.0.0.0",
			processName: undefined,
			pid: undefined,
			command: undefined,
			startedAt: undefined,
		});
	});

	it("带上 helper 从 /proc 读出的命令行与启动时间", () => {
		expect(
			fromHelperListener({
				port: 5173,
				address: "::",
				process: "node",
				pid: 7,
				command: "node vite --port 5173",
				startedAt: 1_700_000_000_000,
			}),
		).toMatchObject({ command: "node vite --port 5173", startedAt: 1_700_000_000_000 });
	});
});

describe("系统端口", () => {
	it("特权端口与这条连接自己的 ssh 端口算敏感，用户起的服务不算", () => {
		expect(isSensitiveListenerPort(22)).toBe(true);
		expect(isSensitiveListenerPort(80)).toBe(true);
		expect(isSensitiveListenerPort(2222, 2222)).toBe(true);
		expect(isSensitiveListenerPort(3000, 2222)).toBe(false);
		expect(isSensitiveListenerPort(1024)).toBe(false);
	});
});

describe("进程信息", () => {
	it("把 ps 的已运行时长换成启动时间，命令行保留空格", () => {
		const now = 1_700_000_000_000;
		const output = [
			"  1234       05:07 node /srv/app/node_modules/.bin/vite --port 5173",
			"   800 3-02:00:01 /usr/sbin/sshd -D",
			"  9001    01:02:03 python -m http.server 8000",
			"garbage line",
		].join("\n");

		const info = parseProcessInfo(output, now);

		expect(info.get(1234)).toEqual({
			command: "node /srv/app/node_modules/.bin/vite --port 5173",
			startedAt: now - (5 * 60 + 7) * 1000,
		});
		expect(info.get(800)?.startedAt).toBe(now - ((3 * 24 + 2) * 3600 + 1) * 1000);
		expect(info.get(9001)?.startedAt).toBe(now - 3723 * 1000);
		expect(info.size).toBe(3);
	});

	it("回环查询只提交合法 PID，并按远端 ps 的列顺序恢复命令与时间", () => {
		const result = runScript(`
			ps() {
				[ "$LC_ALL" = C ] && [ "$*" = '-o pid= -o etime= -o args= -p 42,77' ] || return 1
				printf '42 00:10 node app.js\\n77 01:20 python worker.py\\n'
			}
			${buildProcessInfoCommand([42, 0, -1, 1.5, Number.NaN, 77])}`);
		expect(result.status).toBe(0);
		expect([...parseProcessInfo(result.stdout, 100_000)]).toEqual([
			[42, { command: "node app.js", startedAt: 90_000 }],
			[77, { command: "python worker.py", startedAt: 20_000 }],
		]);
	});

	// Git for Windows 的 ps 使用 MSYS 进程表，不支持按原生 Node PID 查 POSIX etime。
	it.runIf(process.platform !== "win32")("命令在本机的 ps 上跑得通", () => {
		const result = runScript(buildProcessInfoCommand([process.pid]));
		expect(result.status).toBe(0);
		const info = parseProcessInfo(result.stdout, Date.now());
		expect(info.get(process.pid)?.command).toBeTruthy();
		expect(info.get(process.pid)?.startedAt).toBeLessThanOrEqual(Date.now());
	});
});

describe("终止进程", () => {
	it("拒绝对 0、1 与负数发信号——那是进程组与 init", () => {
		expect(() => buildTerminateProcessCommand(0, false)).toThrow();
		expect(() => buildTerminateProcessCommand(1, false)).toThrow();
		expect(() => buildTerminateProcessCommand(-5, true)).toThrow();
	});

	// 只替换系统命令，不向本机进程发信号；真实脚本必须保留失败、轮询和僵尸退出的区别。
	it.each([
		{ signal: "TERM", sent: 1, probe: 0, state: "S", expected: 1, checks: 0 },
		{ signal: "TERM", sent: 0, probe: 0, state: "S", expected: PROCESS_STILL_ALIVE_EXIT_CODE, checks: 20 },
		{ signal: "TERM", sent: 0, probe: 0, state: "Z", expected: 0, checks: 1 },
		{ signal: "KILL", sent: 0, probe: 1, state: "S", expected: 0, checks: 1 },
	])("回环 $signal：发送=$sent，存活检查=$probe，状态=$state", ({ signal, sent, probe, state, expected, checks }) => {
		const result = runScript(`
			kill() {
				case "$*" in
					'-s ${signal} 4242') echo sent; return ${sent} ;;
					'-0 4242') echo probe; return ${probe} ;;
					*) exit 99 ;;
				esac
			}
			ps() { echo ${state}; }
			sleep() { :; }
			${buildTerminateProcessCommand(4242, signal === "KILL")}`);
		expect(result.status).toBe(expected);
		const events = result.stdout.trim().split("\n");
		expect(events[0]).toBe("sent");
		expect(events.slice(1)).toEqual(Array(checks).fill("probe"));
	});
});

// 原生 Windows PID 和信号语义与 MSYS 不同，不能用 Git sh 模拟真实进程退出。
describe.runIf(process.platform !== "win32")("POSIX 进程终止实测", () => {
	it.each([false, true])("等待真实退出，忽略 SIGTERM：%s", async (ignoreTerm) => {
		const child = spawn("/bin/sh", ["-c", `${ignoreTerm ? "trap '' TERM; " : ""}echo ready; exec sleep 30`]);
		await once(child, "spawn");
		const exited = once(child, "exit");
		try {
			// 确认 trap 已安装，避免父进程先发信号使强停用例偶发失败。
			await once(child.stdout, "data");
			const pid = child.pid;
			if (!pid) throw new Error("Missing child PID");
			const term = runScript(buildTerminateProcessCommand(pid, false));
			if (ignoreTerm) {
				expect(term.status).toBe(PROCESS_STILL_ALIVE_EXIT_CODE);
				expect(runScript(buildTerminateProcessCommand(pid, true)).status).toBe(0);
			} else {
				expect(term.status).toBe(0);
			}
			expect(await exited).toEqual([null, ignoreTerm ? "SIGKILL" : "SIGTERM"]);
		} finally {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			await exited;
		}
	});

	it("进程不存在时 kill 自己报错，退出码非零且不是「还活着」", () => {
		// 超过 Linux 与 macOS 的进程号上限，不能假定 999999 恰好无人使用。
		const result = runScript(buildTerminateProcessCommand(2_147_483_647, false));
		expect(result.status).not.toBe(0);
		expect(result.status).not.toBe(PROCESS_STILL_ALIVE_EXIT_CODE);
	});
});
