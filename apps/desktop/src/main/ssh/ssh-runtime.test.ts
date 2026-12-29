import type { SshHost, SshProcessInvocation } from "@pi-square/ssh-transport";
import { afterEach, expect, it, vi } from "vitest";
import { probeSshHost } from "./ssh-host-probe.js";
import { getSshConnection, getSshConnectionManager, getSshHost, getSshHostStatus } from "./ssh-runtime.js";

const fixture = vi.hoisted(() => ({
	hosts: [] as SshHost[],
	env: {} as NodeJS.ProcessEnv,
	commands: [] as string[],
	changeHost: false,
	exitCode: 0,
}));
vi.mock("electron", () => ({
	app: { isPackaged: false, getAppPath: () => "" },
	BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock("../logger.js", () => ({ getAppLogger: () => ({ info: vi.fn(), warn: vi.fn() }) }));
vi.mock("../config/desktop-config-store.js", () => ({
	readConfigSync: () => ({ sshHosts: structuredClone(fixture.hosts) }),
}));
vi.mock("../credentials/desktop-credential-vault.js", () => ({
	getDesktopCredentialVault: () => {
		throw new Error("No real vault");
	},
}));
vi.mock("@pi-square/action-rpc", () => ({
	getPiSquareHomePath: () => {
		throw new Error("No real profile");
	},
}));
vi.mock("@pi-square/ssh-transport", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	createNodeSshProcessRunner: ({ baseEnv }: { baseEnv: NodeJS.ProcessEnv }) => {
		fixture.env = baseEnv;
		return {
			run: async ({ argv }: SshProcessInvocation) => {
				const probe = argv.at(-1)?.includes("uname");
				fixture.commands.push(argv.at(-2) ?? "");
				if (fixture.changeHost && probe) {
					fixture.hosts = [{ ...fixture.hosts[0], target: "other.invalid" }];
					getSshConnectionManager().invalidate("test");
				}
				return {
					exitCode: probe ? 0 : fixture.exitCode,
					stderr: "",
					aborted: false,
					stdout: Buffer.from(probe ? "Linux\nx86_64\n" : "pi-square-home=/home/test\n"),
				};
			},
		};
	},
}));

const host: SshHost = { id: "test", label: "test", target: "test.invalid", source: "manual" };
function configure() {
	// 不初始化 POSIX 控制目录，也不执行本机 ssh 或 wsl.exe。
	const isolated = Object.create(process);
	Object.defineProperty(isolated, "platform", { value: "win32" });
	Object.defineProperty(isolated, "env", {
		value: {
			SystemRoot: "C:\\Windows",
			TENGEN_TOKEN: "old",
			PI_SQUARE_GIT_SSH_TOKEN: "other",
			SSH_ASKPASS: "untrusted",
			NODE_OPTIONS: "untrusted",
		},
	});
	vi.stubGlobal("process", isolated);
	fixture.hosts = [host];
}
afterEach(() => {
	getSshConnectionManager().invalidate(host.id);
	fixture.commands = [];
	fixture.changeHost = false;
	fixture.exitCode = 0;
	vi.unstubAllGlobals();
});

it("SSH 子进程不继承旧令牌、其他连接的认证通道、启动脚本或 Node 注入", async () => {
	configure();
	expect(await probeSshHost(host.id)).toMatchObject({ ok: true, homeDirectory: "/home/test" });
	expect(fixture.env).toEqual({ SystemRoot: "C:\\Windows" });
	expect(getSshHostStatus(host.id)).toBe("connected");
});

it("重复登记和旧产品密钥路径不能用于 SSH，WSL 按当前发行版核验", () => {
	configure();
	fixture.hosts = [host, { ...host, kind: "wsl", target: "Linux" }];
	expect(getSshHost(host.id)).toBeUndefined();
	fixture.hosts = [{ ...host, identityFile: "C:\\user\\.tengen\\key" }];
	expect(getSshHost(host.id)).toBeUndefined();
	fixture.hosts = [{ ...host, kind: "wsl", target: "Linux" }];
	const first = getSshConnection(host.id);
	expect(first.host).toMatchObject({ distro: "Linux" });
	fixture.hosts = [{ ...host, kind: "wsl", target: "Other" }];
	expect(() => getSshConnection(host.id)).toThrow();
	expect(getSshConnection(host.id).host).toMatchObject({ distro: "Other" });
	expect(fixture.commands).toEqual([]);
});

it("远端诊断失败不能把部分输出当作成功", async () => {
	configure();
	fixture.exitCode = 1;
	expect(await probeSshHost(host.id)).toMatchObject({ ok: false, homeDirectory: "" });
	expect(fixture.commands).toEqual([host.target, host.target]);
});

it("平台探测期间换机，不在原机继续执行，也不把新机标为已连接", async () => {
	configure();
	fixture.changeHost = true;
	expect(await probeSshHost(host.id)).toMatchObject({ ok: false, homeDirectory: "" });
	expect(fixture.commands).toEqual([host.target]);
	expect(getSshHostStatus(host.id)).toBe("disconnected");
});
