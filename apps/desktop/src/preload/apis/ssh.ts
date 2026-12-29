import type { IpcRenderer, IpcRendererEvent } from "electron";
import { SSH_CHANNELS, type SshHostStatusEvent } from "../../shared/ssh-ipc.js";
import { SSH_PROMPT_CHANNELS, type SshPromptRequestEvent } from "../../shared/ssh-prompt-ipc.js";
import type { DesktopApi } from "../api.js";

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

export function createSshApi(ipc: IpcRenderer): Pick<DesktopApi, "ssh"> {
	return {
		ssh: {
			listHosts: () => ipc.invoke(CHANNELS.LIST_HOSTS),
			createHost: (input) => ipc.invoke(CHANNELS.CREATE_HOST, input),
			updateHost: (input) => ipc.invoke(CHANNELS.UPDATE_HOST, input),
			removeHost: (hostId) => ipc.invoke(CHANNELS.REMOVE_HOST, hostId),
			rebindHost: (input) => ipc.invoke(CHANNELS.REBIND_HOST, input),
			listConfigAliases: () => ipc.invoke(CHANNELS.LIST_CONFIG_ALIASES),
			listWslDistros: () => ipc.invoke(CHANNELS.LIST_WSL_DISTROS),
			importFromConfig: (aliases) => ipc.invoke(CHANNELS.IMPORT_CONFIG, [...aliases]),
			testHost: (hostId) => ipc.invoke(CHANNELS.TEST_HOST, hostId),
			getHostStatus: (hostId) => ipc.invoke(CHANNELS.HOST_STATUS, hostId),
			listRemoteDirectory: (input) => ipc.invoke(CHANNELS.LIST_REMOTE_DIR, input),
			listListeningPorts: (hostId) => ipc.invoke(CHANNELS.LIST_LISTENING_PORTS, hostId),
			listPortForwards: (hostId) => ipc.invoke(CHANNELS.LIST_FORWARDS, hostId ?? ""),
			openPortForward: (request) => ipc.invoke(CHANNELS.OPEN_FORWARD, request),
			closePortForward: (input) => ipc.invoke(CHANNELS.CLOSE_FORWARD, input),
			terminateRemoteProcess: (input) => ipc.invoke(CHANNELS.TERMINATE_PROCESS, input),
			onPortForwardsChanged: (listener) => {
				const handler = (): void => listener();
				ipc.on(SSH_CHANNELS.PORT_FORWARDS_CHANGED, handler);
				return () => ipc.removeListener(SSH_CHANNELS.PORT_FORWARDS_CHANGED, handler);
			},
			onHostsChanged: (listener) => {
				const handler = (): void => listener();
				ipc.on(SSH_CHANNELS.HOSTS_CHANGED, handler);
				return () => ipc.removeListener(SSH_CHANNELS.HOSTS_CHANGED, handler);
			},
			onHostStatusChanged: (listener) => {
				const handler = (_event: IpcRendererEvent, payload: SshHostStatusEvent): void => listener(payload);
				ipc.on(SSH_CHANNELS.HOST_STATUS, handler);
				return () => ipc.removeListener(SSH_CHANNELS.HOST_STATUS, handler);
			},
			onPromptRequest: (listener) => {
				const handler = (_event: IpcRendererEvent, payload: SshPromptRequestEvent): void => listener(payload);
				ipc.on(SSH_PROMPT_CHANNELS.REQUEST, handler);
				return () => ipc.removeListener(SSH_PROMPT_CHANNELS.REQUEST, handler);
			},
			onPromptCancelled: (listener) => {
				const handler = (_event: IpcRendererEvent, id: string): void => listener(id);
				ipc.on(SSH_PROMPT_CHANNELS.CANCEL, handler);
				return () => ipc.removeListener(SSH_PROMPT_CHANNELS.CANCEL, handler);
			},
			respondToPrompt: (response) => ipc.send(SSH_PROMPT_CHANNELS.RESPOND, response),
			forgetGitPassphrases: () => ipc.invoke(SSH_PROMPT_CHANNELS.FORGET_GIT_PASSPHRASES),
		},
	};
}
