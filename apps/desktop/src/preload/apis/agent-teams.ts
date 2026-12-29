import type { IpcRenderer } from "electron";
import type { DesktopApi } from "../api.js";
import { subscribeById } from "./helper.js";

const STREAM_EVENT = "pi-square:agent-teams:stream-event";
const CHANGED_EVENT = "pi-square:agent-teams:changed";
const MEMBER_MODELS_CHANGED_EVENT = "pi-square:agent-teams:member-models-changed";

export function createAgentTeamsApi(ipc: IpcRenderer): Pick<DesktopApi, "agentTeams"> {
	return {
		agentTeams: {
			list: () => ipc.invoke("pi-square:agent-teams:list"),
			onChanged: (listener) => {
				const handler = (): void => listener();
				ipc.on(CHANGED_EVENT, handler);
				return () => {
					ipc.removeListener(CHANGED_EVENT, handler);
				};
			},
			onMemberModelsChanged: (listener) => {
				const handler = (_event: unknown, teamId: unknown): void => {
					if (typeof teamId === "string") listener(teamId);
				};
				ipc.on(MEMBER_MODELS_CHANGED_EVENT, handler);
				return () => {
					ipc.removeListener(MEMBER_MODELS_CHANGED_EVENT, handler);
				};
			},
			listBlueprints: () => ipc.invoke("pi-square:agent-teams:list-blueprints"),
			createAgent: (input) => ipc.invoke("pi-square:agent-teams:create-agent", input),
			updateAgent: (id, input) => ipc.invoke("pi-square:agent-teams:update-agent", id, input),
			deleteAgent: (id, input) => ipc.invoke("pi-square:agent-teams:delete-agent", id, input),
			previewAgentUpdate: (id) => ipc.invoke("pi-square:agent-teams:preview-agent-update", id),
			previewAgentDelete: (id) => ipc.invoke("pi-square:agent-teams:preview-agent-delete", id),
			createTeam: (input) => ipc.invoke("pi-square:agent-teams:create-team", input),
			updateTeam: (id, input) => ipc.invoke("pi-square:agent-teams:update-team", id, input),
			deleteTeam: (id, input) => ipc.invoke("pi-square:agent-teams:delete-team", id, input),
			createSession: (teamId) => ipc.invoke("pi-square:agent-teams:create-session", teamId),
			createSessionRecord: (teamId, options) =>
				options
					? ipc.invoke("pi-square:agent-teams:create-session-record", teamId, options)
					: ipc.invoke("pi-square:agent-teams:create-session-record", teamId),
			listSessions: (teamId) => ipc.invoke("pi-square:agent-teams:list-sessions", teamId),
			listSidebarConversations: () => ipc.invoke("pi-square:agent-teams:list-sidebar-conversations"),
			renameSession: (reference, name) => ipc.invoke("pi-square:agent-teams:rename-session", reference, name),
			deleteSession: (reference, mode) => ipc.invoke("pi-square:agent-teams:delete-session", reference, mode),
			updateModelSettings: (id, input) => ipc.invoke("pi-square:agent-teams:update-model-settings", id, input),
			listMemberModels: (teamId) => ipc.invoke("pi-square:agent-teams:list-member-models", teamId),
			setMemberModel: (teamId, memberId, selection) =>
				ipc.invoke("pi-square:agent-teams:set-member-model", teamId, memberId, selection),
			setExecutionMode: (id, mode) => ipc.invoke("pi-square:agent-teams:set-execution-mode", id, mode),
			getSession: (id) => ipc.invoke("pi-square:agent-teams:get-session", id),
			subscribe: (id, handler) =>
				subscribeById(
					ipc,
					"pi-square:agent-teams:subscribe",
					STREAM_EVENT,
					"pi-square:agent-teams:unsubscribe",
					handler,
					[id],
				),
			abort: (id) => ipc.invoke("pi-square:agent-teams:abort", id),
			uploadAvatar: () => ipc.invoke("pi-square:agent-teams:upload-avatar"),
			sendMessage: (id, input) => ipc.invoke("pi-square:agent-teams:send-message", id, input),
		},
	};
}
