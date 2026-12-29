import { listWslDistros } from "@pi-square/runtime-node/coding";
import type { SshHostInput } from "@pi-square/ssh-transport";
import { type IpcMainInvokeEvent, ipcMain } from "electron";
import { SSH_PROMPT_CHANNELS } from "../../shared/ssh-prompt-ipc.js";
import { getDesktopCredentialVault } from "../credentials/desktop-credential-vault.js";
import { forgetGitSshPassphrases } from "../ssh/git-ssh-passphrases.js";
import { getSshPortForwardService } from "../ssh/port-forward-service.js";
import { probeSshHost } from "../ssh/ssh-host-probe.js";
import { SshHostRebindError } from "../ssh/ssh-host-service.js";
import { getSshHostService, listSshConfigAliases, syncHostPassword } from "../ssh/ssh-host-service-instance.js";
import { getSshConnection, getSshHostStatus } from "../ssh/ssh-runtime.js";

const CHANNELS = {
	LIST_HOSTS: "pi-square:ssh:list-hosts",
	CREATE_HOST: "pi-square:ssh:create-host",
	UPDATE_HOST: "pi-square:ssh:update-host",
	REMOVE_HOST: "pi-square:ssh:remove-host",
	REBIND_HOST: "pi-square:ssh:rebind-host",
	IMPORT_CONFIG: "pi-square:ssh:import-config",
	LIST_CONFIG_ALIASES: "pi-square:ssh:list-config-aliases",
	LIST_WSL_DISTROS: "pi-square:ssh:list-wsl-distros",
	TEST_HOST: "pi-square:ssh:test-host",
	HOST_STATUS: "pi-square:ssh:get-host-status",
	LIST_REMOTE_DIR: "pi-square:ssh:list-remote-dir",
	LIST_LISTENING_PORTS: "pi-square:ssh:list-listening-ports",
	LIST_FORWARDS: "pi-square:ssh:list-port-forwards",
	OPEN_FORWARD: "pi-square:ssh:open-port-forward",
	CLOSE_FORWARD: "pi-square:ssh:close-port-forward",
	TERMINATE_PROCESS: "pi-square:ssh:terminate-process",
} as const;

function asString(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function asPort(value: unknown): number {
	// 端口号的合法区间由服务判定并给出可读错误，这里只负责把非数字挡成一个必然被拒的值。
	return typeof value === "number" ? value : -1;
}

function toHostInput(value: unknown): SshHostInput {
	const raw = (value ?? {}) as Record<string, unknown>;
	if (raw.kind !== undefined && raw.kind !== "wsl" && raw.kind !== "ssh") throw new Error("Invalid host kind");
	if (raw.kind === "wsl" && process.platform !== "win32") throw new Error("WSL requires Windows");
	return {
		kind: raw.kind === "wsl" ? "wsl" : undefined,
		label: asString(raw.label),
		target: asString(raw.target),
		port: typeof raw.port === "number" ? raw.port : undefined,
		identityFile: typeof raw.identityFile === "string" ? raw.identityFile : undefined,
		authMethod: raw.authMethod === "password" ? "password" : "key",
	};
}

export function registerSshIpc(): () => void {
	function handle(channel: string, listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) {
		ipcMain.handle(channel, (event, ...args: unknown[]) => {
			if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame) {
				throw new Error("Untrusted SSH settings caller");
			}
			return listener(event, ...args);
		});
	}
	handle(SSH_PROMPT_CHANNELS.FORGET_GIT_PASSPHRASES, () => {
		forgetGitSshPassphrases(getDesktopCredentialVault());
	});
	handle(CHANNELS.LIST_HOSTS, async () => {
		const hosts = await getSshHostService().list();
		// 状态是运行期信息，不进配置文件；列表一并带上，省得 UI 再逐台问一遍。
		return hosts.map((host) => ({ ...host, status: getSshHostStatus(host.id) }));
	});

	handle(CHANNELS.CREATE_HOST, async (_event, input: unknown) => {
		const raw = (input ?? {}) as Record<string, unknown>;
		const created = await getSshHostService().create(toHostInput(input));
		syncHostPassword(created, raw.password);
		return created;
	});

	handle(CHANNELS.UPDATE_HOST, async (_event, input: unknown) => {
		const raw = (input ?? {}) as Record<string, unknown>;
		const updated = await getSshHostService().update(asString(raw.id), toHostInput(raw));
		syncHostPassword(updated, raw.password);
		return updated;
	});

	handle(CHANNELS.REMOVE_HOST, async (_event, hostId: unknown) => {
		await getSshHostService().remove(asString(hostId));
	});

	// 结果而非异常：IPC 只把异常的 message 带过去，界面要按拒绝原因给出不同的说明。
	handle(CHANNELS.REBIND_HOST, async (_event, input: unknown) => {
		const raw = (input ?? {}) as Record<string, unknown>;
		const hostId = asString(raw.hostId);
		try {
			const host = await getSshHostService().rebind(hostId, asString(raw.orphanId));
			return { ok: true, host };
		} catch (error) {
			if (error instanceof SshHostRebindError) {
				return { ok: false, reason: error.reason, projectCount: error.projectCount };
			}
			throw error;
		}
	});

	handle(CHANNELS.LIST_CONFIG_ALIASES, () => listSshConfigAliases());

	// 本机 WSL 发行版：设置页用它填下拉，用户不必自己记住 wsl -l -q 的输出。
	handle(CHANNELS.LIST_WSL_DISTROS, () => listWslDistros());

	handle(CHANNELS.IMPORT_CONFIG, (_event, aliases: unknown) =>
		getSshHostService().importFromSshConfig(
			Array.isArray(aliases) ? aliases.filter((item): item is string => typeof item === "string") : [],
		),
	);

	handle(CHANNELS.TEST_HOST, (_event, hostId: unknown) => probeSshHost(asString(hostId)));

	handle(CHANNELS.HOST_STATUS, (_event, hostId: unknown) => getSshHostStatus(asString(hostId)));

	// 远端目录浏览器：添加远程项目时用它选目录。
	handle(CHANNELS.LIST_REMOTE_DIR, async (_event, input: unknown) => {
		const raw = (input ?? {}) as Record<string, unknown>;
		const connection = getSshConnection(asString(raw.hostId));
		// 缺省从家目录开始，而不是 `/`——用户的项目几乎总在家目录下。
		const remotePath = await connection.expandRemotePath(asString(raw.remotePath) || "~");
		const entries = await connection.listDirectory(remotePath);
		return { remotePath, entries };
	});

	// 远端正在监听的端口：端口面板据此给出「要不要转发它」的候选。
	handle(CHANNELS.LIST_LISTENING_PORTS, (_event, hostId: unknown) =>
		getSshConnection(asString(hostId)).listListeningPorts(),
	);

	// 端口面板里「停掉这个服务」。pid 由界面从扫描结果里带回来，非法值交给连接层拒绝。
	handle(CHANNELS.TERMINATE_PROCESS, (_event, input: unknown) => {
		const raw = (input ?? {}) as Record<string, unknown>;
		return getSshConnection(asString(raw.hostId)).terminateProcess(typeof raw.pid === "number" ? raw.pid : -1, {
			force: raw.force === true,
		});
	});

	handle(CHANNELS.LIST_FORWARDS, (_event, hostId: unknown) => {
		const scope = asString(hostId);
		return getSshPortForwardService().list(scope === "" ? undefined : scope);
	});

	handle(CHANNELS.OPEN_FORWARD, (_event, input: unknown) => {
		const raw = (input ?? {}) as Record<string, unknown>;
		return getSshPortForwardService().open({
			hostId: asString(raw.hostId),
			remotePort: asPort(raw.remotePort),
			// 给了就按用户点名的号来，包括「把已有的这条换到这个号上」。
			localPort: typeof raw.localPort === "number" ? raw.localPort : undefined,
			label: typeof raw.label === "string" ? raw.label : undefined,
			source: raw.source === "detected" ? "detected" : "manual",
		});
	});

	handle(CHANNELS.CLOSE_FORWARD, (_event, input: unknown) => {
		const raw = (input ?? {}) as Record<string, unknown>;
		return getSshPortForwardService().close(asString(raw.hostId), asPort(raw.remotePort));
	});

	return () => {
		for (const channel of Object.values(CHANNELS)) ipcMain.removeHandler(channel);
		ipcMain.removeHandler(SSH_PROMPT_CHANNELS.FORGET_GIT_PASSPHRASES);
	};
}
