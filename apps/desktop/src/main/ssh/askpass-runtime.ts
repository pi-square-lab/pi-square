import { isDeepStrictEqual } from "node:util";
import { buildAskpassEnvironment, type SshHost } from "@pi-square/ssh-transport";
import { app } from "electron";
import { getDesktopCredentialVault } from "../credentials/desktop-credential-vault.js";
import { getAppLogger } from "../logger.js";
import { findLauncher } from "./askpass-assets.js";
import { createSshAskpassChannel, type SshAskpassChannel } from "./askpass-server.js";
import { askSshPromptInRenderer } from "./ssh-prompt-broker.js";
import { SshPromptService } from "./ssh-prompt-service.js";

const log = getAppLogger("ssh-askpass");

const channels = new Map<string, SshAskpassChannel>();

function createPromptService(resolveHost: (hostId: string) => SshHost | undefined): SshPromptService {
	return new SshPromptService({
		resolveHost,
		readStoredSecret: (ref) => {
			const vault = getDesktopCredentialVault();
			// 安全存储不可用（例如 Linux 上只有明文后端）时当作没有存档，改为问用户。
			if (!vault.isAvailable() || !vault.has(ref)) return undefined;
			try {
				return vault.get(ref);
			} catch (error) {
				log.warn("failed to read stored ssh secret", error);
				return undefined;
			}
		},
		writeStoredSecret: (ref, value) => {
			try {
				getDesktopCredentialVault().put(ref, value, { kind: ref.name, consumer: "ssh" });
			} catch (error) {
				// 存不下不该让这次连接失败——用户已经把口令给我们了。
				log.warn("failed to store ssh secret", error);
			}
		},
		removeStoredSecret: (ref) => {
			try {
				getDesktopCredentialVault().remove(ref);
			} catch (error) {
				log.warn("failed to drop stale ssh secret", error);
			}
		},
		askUser: (request, signal) => askSshPromptInRenderer(request, signal ? { signal } : undefined),
	});
}

export function resolveAskpassEnvironment(
	hostId: string,
	resolveHost: (hostId: string) => SshHost | undefined,
	lifetime?: AbortSignal,
): Record<string, string> {
	lifetime?.throwIfAborted();
	disposeAskpassChannel(hostId);
	const host = structuredClone(resolveHost(hostId));
	if (!host || host.kind === "wsl" || host.id !== hostId) throw new Error("Invalid SSH prompt binding");
	const assets = findLauncher();
	// 缺少资源时允许免交互密钥登录，不能采用父进程的 askpass。
	if (!assets) return { SSH_ASKPASS_REQUIRE: "never" };
	const service = createPromptService((id) =>
		id === host.id && isDeepStrictEqual(resolveHost(id), host) ? host : undefined,
	);
	const channel = createSshAskpassChannel(host.id, service.resolve, () => log.warn("SSH prompt channel unavailable"));
	channels.set(host.id, channel);
	lifetime?.addEventListener(
		"abort",
		() => {
			if (channels.get(hostId) === channel) disposeAskpassChannel(hostId);
		},
		{ once: true },
	);
	return {
		...buildAskpassEnvironment(assets.launcher.replaceAll("\\", "/"), process.env.DISPLAY),
		PI_SQUARE_GIT_SSH_MODE: "askpass",
		PI_SQUARE_GIT_SSH_ENDPOINT: channel.socketPath,
		PI_SQUARE_GIT_SSH_TOKEN: channel.token,
		PI_SQUARE_GIT_SSH_NODE: app.getPath("exe"),
		PI_SQUARE_GIT_SSH_ENTRY: assets.entry,
	};
}

export function disposeAskpassChannel(hostId: string): void {
	channels.get(hostId)?.close();
	channels.delete(hostId);
}
