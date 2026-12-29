import { homedir } from "node:os";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { spawnLocalPty } from "./local-pty-backend.js";
import { createWslPtyBackendFactory, resolveWslTerminalInvocation } from "./wsl-pty-backend.js";

describe("WSL 终端启动参数", () => {
	it("用 --cd 指定发行版内目录，pty 自己留在本机家目录", () => {
		const invocation = resolveWslTerminalInvocation({ distro: "Ubuntu", remotePath: "/home/me/proj" });

		expect(invocation.file).toBe("wsl.exe");
		expect(invocation.args).toEqual(["-d", "Ubuntu", "--cd", "/home/me/proj"]);
		// pty 是 Windows 进程，cwd 不能是 POSIX 路径。
		expect(invocation.cwd).toBe(homedir());
	});

	it("不带命令：终端要的是一个交互登录 shell，跑完就退的壳没有意义", () => {
		const invocation = resolveWslTerminalInvocation({ distro: "Ubuntu", remotePath: "/srv/app" });

		expect(invocation.args.some((arg) => arg === "-c" || arg === "--exec")).toBe(false);
	});

	it("允许换 wsl 二进制与宿主 cwd（便于测试与自定义安装位置）", () => {
		const invocation = resolveWslTerminalInvocation({
			distro: "kali-linux",
			remotePath: "/root",
			wslBinary: "D:\\tools\\wsl.exe",
			homeDirectory: "C:\\tmp",
		});

		expect(invocation).toEqual({
			file: "D:\\tools\\wsl.exe",
			args: ["-d", "kali-linux", "--cd", "/root"],
			cwd: "C:\\tmp",
		});
	});
});

vi.mock("./local-pty-backend.js", () => ({ spawnLocalPty: vi.fn() }));

describe("WSL 终端后端分发", () => {
	it("只向选定发行版交付终端环境，不传递宿主 askpass 和旧产品凭据", async () => {
		vi.stubEnv("TENGEN_ASKPASS_TOKEN", "old");
		vi.stubEnv("PI_SQUARE_ASKPASS_TOKEN", "current");
		vi.stubEnv("WSLENV", "TENGEN_ASKPASS_TOKEN:PI_SQUARE_ASKPASS_TOKEN");
		onTestFinished(() => {
			vi.unstubAllEnvs();
		});
		const factory = createWslPtyBackendFactory({ resolveDistro: () => "Linux-Test" });
		await factory.open({ cwd: "ssh://fixture/srv/app", cols: 80, rows: 24 });
		const [{ args, env = {} }] = vi.mocked(spawnLocalPty).mock.calls[0];
		expect(args).toEqual(["-d", "Linux-Test", "--cd", "/srv/app"]);
		expect(env.WSL_UTF8).toBe("1");
		expect(env.TENGEN_ASKPASS_TOKEN).toBeUndefined();
		expect(env.PI_SQUARE_ASKPASS_TOKEN).toBeUndefined();
		expect(env.WSLENV).toBeUndefined();
	});
	it("项目不是远端 URI 时明确报错，不去猜发行版", async () => {
		const factory = createWslPtyBackendFactory({ resolveDistro: () => "Ubuntu" });

		await expect(factory.open({ cwd: "C:\\repo", cols: 80, rows: 24 })).rejects.toThrow(/requires a remote project/);
	});

	it("主机不是 WSL 时明确报错，不退化成别的终端", async () => {
		const factory = createWslPtyBackendFactory({ resolveDistro: () => undefined });

		await expect(factory.open({ cwd: "ssh://build-01/srv/app", cols: 80, rows: 24 })).rejects.toThrow(
			/is not a WSL distribution/,
		);
	});
});
