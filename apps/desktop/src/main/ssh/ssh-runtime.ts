import { createHash } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getPiSquareHomePath } from "@pi-square/action-rpc";
import {
	buildControlPath,
	createNodeSshProcessRunner,
	normalizeSshHostInput,
	type SshConnection,
	SshConnectionManager,
	type SshConnectionStatus,
	type SshHost,
} from "@pi-square/ssh-transport";
import { readConfigSync } from "../config/desktop-config-store.js";
import { getAppLogger } from "../logger.js";
import { resolveAskpassEnvironment } from "./askpass-runtime.js";
import { resolveSshHelperBinary } from "./helper-assets.js";
import { broadcastSshHostStatus } from "./ssh-events.js";

const log = getAppLogger("ssh");

let manager: SshConnectionManager | undefined;

/**
 * ControlMaster socket 的存放目录。
 *
 * 这是个 Unix domain socket 路径，`sun_path` 在 macOS 上只有 104 字节。优先放在
 * pi-square 主目录下（通常很短），但用户的家目录可能很长——例如域账号或中文用户名——
 * 那时退回 `/tmp`。两者都超长时 buildControlPath 会抛，让失败在连接前就暴露出来，
 * 而不是变成一次原因完全看不出的连接超时。
 *
 * Windows 上返回 undefined，即不复用连接：系统自带的 OpenSSH 不支持 ControlMaster，
 * 带上相关选项的每条命令都以 `getsockname failed: Not a socket` 失败。代价是每次操作
 * 都要重新握手；文件读写在 helper 就绪后走它的常驻通道，受影响的主要是执行命令。
 */
function resolveControlDirectory(): string | undefined {
	if (process.platform === "win32") return undefined;
	const home = getPiSquareHomePath();
	const profile = createHash("sha256").update(home).digest("hex").slice(0, 16);
	const candidates = [join(home, "ssh"), join(tmpdir(), `pi-square-ssh-${profile}`)];
	for (const candidate of candidates) {
		try {
			mkdirSync(candidate, { recursive: true, mode: 0o700 });
			const info = lstatSync(candidate);
			if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) continue;
			if (Buffer.byteLength(buildControlPath(candidate, "probe")) > 100) continue;
			return candidate;
		} catch {
			// 建不出来或路径太长，试下一个候选。
		}
	}
	throw new Error("Unable to create a short-enough SSH control socket directory.");
}

/**
 * 进程内唯一的 SSH 连接管理器。
 *
 * 同一代复用连接和探测结果，失效时由管理器一起撤销认证通道与控制套接字。
 */
export function getSshConnectionManager(): SshConnectionManager {
	manager ??= new SshConnectionManager({
		runner: createNodeSshProcessRunner({
			sshBinary:
				process.platform === "win32"
					? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "OpenSSH", "ssh.exe")
					: "/usr/bin/ssh",
			baseEnv: sshEnvironment(),
		}),
		controlDirectory: resolveControlDirectory(),
		// 同步读配置：连接可能在任意一次工具调用中途建立，异步读会让这里变成一个
		// 需要在每个调用点 await 的入口。
		resolveHost: getSshHost,
		// 口令、私钥密码、2FA 和首次主机指纹确认都靠它接到界面上；缺了这套环境变量，
		// 这些连接只会挂到超时。
		resolveEnv: (hostId, lifetime) => resolveAskpassEnvironment(hostId, getSshHost, lifetime),
		helper: {
			resolveBinary: resolveSshHelperBinary,
			// helper 起不来不影响使用，但要能查：否则「后台任务断线就没了」无从解释。
			onDiagnostic: (message) => log.info(message),
		},
		onTrace: () => {
			// 原始命令和输出包含远端路径、目录项，不能进入宿主日志。
			log.warn("remote directory listing parsed to nothing");
		},
		onStatusChanged: broadcastSshHostStatus,
	});
	return manager;
}

export function getSshConnection(hostId: string): SshConnection {
	return getSshConnectionManager().connection(hostId);
}

/** 主机配置（含 `kind`），供终端等需要「这台主机是不是 WSL」的地方读取。 */
export function getSshHost(hostId: string): SshHost | undefined {
	const matches = readConfigSync().sshHosts?.filter((host) => host.id === hostId);
	if (matches?.length !== 1) return;
	const host = matches[0];
	const normalized = normalizeSshHostInput(host);
	if (normalized.target !== host.target) return;
	if (
		host.identityFile
			?.replaceAll("\\", "/")
			.split("/")
			.some((part) => /^\.?tengen2?(data)?([._-]|$)/i.test(part))
	)
		return;
	return host;
}

function sshEnvironment(): NodeJS.ProcessEnv {
	// 只继承 OpenSSH 解析用户配置与系统 agent 所需的环境；不继承宿主令牌、askpass 或 Node 注入项。
	const env: NodeJS.ProcessEnv = {};
	for (const key of [
		"PATH",
		"HOME",
		"USER",
		"LOGNAME",
		"SHELL",
		"LANG",
		"LC_ALL",
		"SSH_AUTH_SOCK",
		"DISPLAY",
		"SystemRoot",
		"WINDIR",
		"USERPROFILE",
		"APPDATA",
		"LOCALAPPDATA",
		"TEMP",
		"TMP",
	]) {
		const value = process.env[key];
		if (value !== undefined) env[key] = value;
	}
	return env;
}

export function getSshHostStatus(hostId: string): SshConnectionStatus {
	return getSshConnectionManager().getStatus(hostId);
}
