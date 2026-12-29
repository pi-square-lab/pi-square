import type { IpcRenderer } from "electron";
import type { DesktopApi } from "../api.js";
import { onIpcEvent } from "./helper.js";

const SCHEDULER_CHANNELS = {
	GET_TASKS: "pi-square:scheduler:get-tasks",
	CREATE_TASK: "pi-square:scheduler:create-task",
	UPDATE_TASK: "pi-square:scheduler:update-task",
	DELETE_TASK: "pi-square:scheduler:delete-task",
	TOGGLE_TASK: "pi-square:scheduler:toggle-task",
	DISABLE_TASK: "pi-square:scheduler:disable-task",
	GET_RECORDS: "pi-square:scheduler:get-records",
	GET_RUNNING: "pi-square:scheduler:get-running",
	GET_SESSION_LINKS: "pi-square:scheduler:get-session-links",
	RUN_NOW: "pi-square:scheduler:run-now",
	ABORT: "pi-square:scheduler:abort",
	EVENT: "pi-square:scheduler:event",
} as const;

export function createSchedulerApi(ipc: IpcRenderer): Pick<DesktopApi, "scheduler"> {
	return {
		scheduler: {
			getTasks: () => ipc.invoke(SCHEDULER_CHANNELS.GET_TASKS),
			createTask: (task) => ipc.invoke(SCHEDULER_CHANNELS.CREATE_TASK, task),
			updateTask: (id, patch) => ipc.invoke(SCHEDULER_CHANNELS.UPDATE_TASK, id, patch),
			deleteTask: (id) => ipc.invoke(SCHEDULER_CHANNELS.DELETE_TASK, id),
			toggleTask: (id) => ipc.invoke(SCHEDULER_CHANNELS.TOGGLE_TASK, id),
			disableTask: (id) => ipc.invoke(SCHEDULER_CHANNELS.DISABLE_TASK, id),
			getRecords: (taskId) => ipc.invoke(SCHEDULER_CHANNELS.GET_RECORDS, taskId),
			getRunningTaskIds: () => ipc.invoke(SCHEDULER_CHANNELS.GET_RUNNING),
			getSessionLinks: () => ipc.invoke(SCHEDULER_CHANNELS.GET_SESSION_LINKS),
			runTaskNow: (id) => ipc.invoke(SCHEDULER_CHANNELS.RUN_NOW, id),
			abortTask: (id) => ipc.invoke(SCHEDULER_CHANNELS.ABORT, id),
			onTaskEvent: (handler) => onIpcEvent(ipc, SCHEDULER_CHANNELS.EVENT, handler),
		},
	};
}
