import type { IpcRenderer } from "electron";
import type { DesktopApi } from "../api.js";
import { onIpcVoidEvent, subscribeById } from "./helper.js";

const IM_CHANNELS = {
	GET_CONFIG: "pi-square:im:get-config",
	SET_CONFIG: "pi-square:im:set-config",
	GET_STATUS: "pi-square:im:get-status",
	SUBSCRIBE_STATUS: "pi-square:im:subscribe-status",
	UNSUBSCRIBE_STATUS: "pi-square:im:unsubscribe-status",
	STATUS_EVENT: "pi-square:im:status-event",
	LOG_EVENT: "pi-square:im:log-event",
	TEST_CONNECTION: "pi-square:im:test-connection",
	RESTART: "pi-square:im:restart",
	GET_RECENT_LOGS: "pi-square:im:get-recent-logs",
	GET_PATHS: "pi-square:im:get-paths",
	PROBE_AGENT_MODEL: "pi-square:im:probe-agent-model",
	WECHAT_START_BIND: "pi-square:im:wechat:start-bind",
	WECHAT_LOGOUT: "pi-square:im:wechat:logout",
	WECHAT_SUBSCRIBE: "pi-square:im:wechat:subscribe",
	WECHAT_UNSUBSCRIBE: "pi-square:im:wechat:unsubscribe",
	WECHAT_BIND_EVENT: "pi-square:im:wechat:bind-event",
	WHATSAPP_START_BIND: "pi-square:im:whatsapp:start-bind",
	WHATSAPP_LOGOUT: "pi-square:im:whatsapp:logout",
	WHATSAPP_SUBSCRIBE: "pi-square:im:whatsapp:subscribe",
	WHATSAPP_UNSUBSCRIBE: "pi-square:im:whatsapp:unsubscribe",
	WHATSAPP_BIND_EVENT: "pi-square:im:whatsapp:bind-event",
	SIGNAL_START_BIND: "pi-square:im:signal:start-bind",
	SIGNAL_LOGOUT: "pi-square:im:signal:logout",
	SIGNAL_SUBSCRIBE: "pi-square:im:signal:subscribe",
	SIGNAL_UNSUBSCRIBE: "pi-square:im:signal:unsubscribe",
	SIGNAL_BIND_EVENT: "pi-square:im:signal:bind-event",
	FEISHU_START_BIND: "pi-square:im:feishu:start-bind",
	FEISHU_SUBSCRIBE: "pi-square:im:feishu:subscribe",
	FEISHU_UNSUBSCRIBE: "pi-square:im:feishu:unsubscribe",
	FEISHU_BIND_EVENT: "pi-square:im:feishu:bind-event",
	CLEAR_CHANNEL: "pi-square:im:clear-channel",
	CLEAR_AUTOMATION_DELIVERY_CHAT: "pi-square:im:clear-automation-delivery-chat",
	SESSION_CHANGED: "pi-square:im:session-changed",
} as const;

export function createImApi(ipc: IpcRenderer): Pick<DesktopApi, "im"> {
	return {
		im: {
			getConfig: () => ipc.invoke(IM_CHANNELS.GET_CONFIG),
			setConfig: (payload) => ipc.invoke(IM_CHANNELS.SET_CONFIG, payload),
			getStatus: () => ipc.invoke(IM_CHANNELS.GET_STATUS),
			subscribeStatus: async (statusHandler, logHandler) => {
				let subscriptionId: string | undefined;
				type StatusSnap = Parameters<typeof statusHandler>[0];
				type LogSnap = Parameters<typeof logHandler>[0];
				const pendingStatus: Array<{ id: string; snap: StatusSnap }> = [];
				const pendingLog: Array<{ id: string; snap: LogSnap }> = [];
				const statusListener = (_event: Electron.IpcRendererEvent, incomingId: string, snapshot: unknown) => {
					const snap = snapshot as StatusSnap;
					if (subscriptionId === undefined) {
						pendingStatus.push({ id: incomingId, snap });
						return;
					}
					if (incomingId === subscriptionId) statusHandler(snap);
				};
				const logListener = (_event: Electron.IpcRendererEvent, incomingId: string, log: unknown) => {
					const snap = log as LogSnap;
					if (subscriptionId === undefined) {
						pendingLog.push({ id: incomingId, snap });
						return;
					}
					if (incomingId === subscriptionId) logHandler(snap);
				};
				ipc.on(IM_CHANNELS.STATUS_EVENT, statusListener);
				ipc.on(IM_CHANNELS.LOG_EVENT, logListener);
				const { subscriptionId: id } = (await ipc.invoke(IM_CHANNELS.SUBSCRIBE_STATUS)) as {
					subscriptionId: string;
				};
				subscriptionId = id;
				for (const { id: incomingId, snap } of pendingStatus) {
					if (incomingId === id) statusHandler(snap);
				}
				for (const { id: incomingId, snap } of pendingLog) {
					if (incomingId === id) logHandler(snap);
				}
				pendingStatus.length = 0;
				pendingLog.length = 0;
				return () => {
					ipc.removeListener(IM_CHANNELS.STATUS_EVENT, statusListener);
					ipc.removeListener(IM_CHANNELS.LOG_EVENT, logListener);
					void ipc.invoke(IM_CHANNELS.UNSUBSCRIBE_STATUS, id);
				};
			},
			testConnection: (payload) => ipc.invoke(IM_CHANNELS.TEST_CONNECTION, payload),
			restart: () => ipc.invoke(IM_CHANNELS.RESTART),
			getRecentLogs: () => ipc.invoke(IM_CHANNELS.GET_RECENT_LOGS),
			getPaths: () => ipc.invoke(IM_CHANNELS.GET_PATHS),
			clearChannel: (transport) => ipc.invoke(IM_CHANNELS.CLEAR_CHANNEL, transport),
			clearAutomationDeliveryChat: () => ipc.invoke(IM_CHANNELS.CLEAR_AUTOMATION_DELIVERY_CHAT),
			probeAgentModel: (ref) => ipc.invoke(IM_CHANNELS.PROBE_AGENT_MODEL, ref),
			onSessionChanged: (handler) => onIpcVoidEvent(ipc, IM_CHANNELS.SESSION_CHANGED, handler),
			wechat: {
				startBind: () => ipc.invoke(IM_CHANNELS.WECHAT_START_BIND),
				logout: () => ipc.invoke(IM_CHANNELS.WECHAT_LOGOUT),
				subscribeBind: (handler) =>
					subscribeById(
						ipc,
						IM_CHANNELS.WECHAT_SUBSCRIBE,
						IM_CHANNELS.WECHAT_BIND_EVENT,
						IM_CHANNELS.WECHAT_UNSUBSCRIBE,
						handler,
						[],
					),
			},
			whatsapp: {
				startBind: () => ipc.invoke(IM_CHANNELS.WHATSAPP_START_BIND),
				logout: () => ipc.invoke(IM_CHANNELS.WHATSAPP_LOGOUT),
				subscribeBind: (handler) =>
					subscribeById(
						ipc,
						IM_CHANNELS.WHATSAPP_SUBSCRIBE,
						IM_CHANNELS.WHATSAPP_BIND_EVENT,
						IM_CHANNELS.WHATSAPP_UNSUBSCRIBE,
						handler,
						[],
					),
			},
			feishu: {
				startBind: () => ipc.invoke(IM_CHANNELS.FEISHU_START_BIND),
				subscribeBind: (handler) =>
					subscribeById(
						ipc,
						IM_CHANNELS.FEISHU_SUBSCRIBE,
						IM_CHANNELS.FEISHU_BIND_EVENT,
						IM_CHANNELS.FEISHU_UNSUBSCRIBE,
						handler,
						[],
					),
			},
			signal: {
				startBind: () => ipc.invoke(IM_CHANNELS.SIGNAL_START_BIND),
				logout: () => ipc.invoke(IM_CHANNELS.SIGNAL_LOGOUT),
				subscribeBind: (handler) =>
					subscribeById(
						ipc,
						IM_CHANNELS.SIGNAL_SUBSCRIBE,
						IM_CHANNELS.SIGNAL_BIND_EVENT,
						IM_CHANNELS.SIGNAL_UNSUBSCRIBE,
						handler,
						[],
					),
			},
		},
	};
}
