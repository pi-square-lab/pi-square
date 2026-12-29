import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseProjectLocation, parseSshConfigAliases, type SshHost } from "@pi-square/ssh-transport";
import { readDesktopConfig, writeSshHosts } from "../config/desktop-config-store.js";
import { getDesktopCredentialVault } from "../credentials/desktop-credential-vault.js";
import { getAppLogger } from "../logger.js";
import { disposeAskpassChannel } from "./askpass-runtime.js";
import { getSshPortForwardService } from "./port-forward-service.js";
import { broadcastSshHostsChanged } from "./ssh-events.js";
import { SshHostService } from "./ssh-host-service.js";
import { sshCredentialRef } from "./ssh-prompt-service.js";
import { getSshConnectionManager } from "./ssh-runtime.js";

let service: SshHostService | undefined;

/** 进程内唯一的 SSH 主机服务，理由同 {@link getDesktopProjectService}。 */
export function getSshHostService(): SshHostService {
	service ??= new SshHostService({
		readHosts: async () => (await readDesktopConfig()).sshHosts ?? [],
		writeHosts: writeSshHosts,
		broadcastChanged: broadcastSshHostsChanged,
		invalidateConnection: (hostId) => {
			disposeAskpassChannel(hostId);
			getSshConnectionManager().invalidate(hostId);
			void getSshPortForwardService()
				.closeHost(hostId)
				.catch(() => getAppLogger("ssh").warn("SSH tunnel cleanup failed"));
		},
		forgetCredentials: (host) => {
			const vault = getDesktopCredentialVault();
			for (const kind of ["password", "passphrase"] as const) vault.remove(sshCredentialRef(host, kind));
		},
		countProjectsOnHost: async (hostId) => {
			const config = await readDesktopConfig();
			return [...config.projects, ...config.archivedProjects].filter((entry) => {
				const location = safeParseLocation(entry.path);
				return location?.kind === "ssh" && location.hostId === hostId;
			}).length;
		},
		generateId: () => randomUUID(),
	});
	return service;
}

/** 口令只留在保险库；空串只复用同一目标原本保存的口令。 */
export function syncHostPassword(host: SshHost, password: unknown): void {
	if (host.kind === "wsl") return;
	const ref = sshCredentialRef(host, "password");
	const vault = getDesktopCredentialVault();
	if (host.authMethod !== "password") {
		vault.remove(ref);
	} else if (typeof password === "string" && password.length > 0) {
		try {
			vault.put(ref, password, { kind: "password", consumer: "ssh" });
		} catch {
			getAppLogger("ssh").warn("SSH password unavailable for storage; authentication may require interaction");
		}
	}
}

/** 读取用户的 `~/.ssh/config`，返回其中可直接连接的别名。文件不存在时返回空列表。 */
export async function listSshConfigAliases(): Promise<string[]> {
	try {
		const content = await readFile(join(homedir(), ".ssh", "config"), "utf8");
		return parseSshConfigAliases(content);
	} catch {
		// 没有 ssh config 是完全正常的情况，不是错误。
		return [];
	}
}

/**
 * 解析失败时返回 undefined 而不是抛。
 *
 * 这里在统计「有多少项目用着这台主机」，一条畸形条目不该让整个删除流程失败；
 * 它本来也不可能指向任何主机。
 */
function safeParseLocation(value: string): ReturnType<typeof parseProjectLocation> | undefined {
	try {
		return parseProjectLocation(value);
	} catch {
		return undefined;
	}
}
