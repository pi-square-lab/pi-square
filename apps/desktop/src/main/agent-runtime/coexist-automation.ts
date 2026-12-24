import { isDeepStrictEqual } from "node:util";
import { type BrowserWindow, dialog } from "electron";
import {
	automationScheduleToCron,
	isAutomationModel,
	isAutomationRunTarget,
	isAutomationSchedule,
	type ScheduledTask,
} from "../../shared/automation.js";
import { mainT } from "../i18n/index.js";
import { isValidSchedule } from "../scheduler/cron.js";
import { loadTasks } from "../scheduler/task-storage.js";
import type { AutomationAuthority } from "./durable-automation.js";

// 运行结果由 Scheduler 回写，不是任务配置。首次绑定的路径只能取自本次真实落盘的会话。
function version({ lastRunAt: _at, lastRunStatus: _status, ...task }: ScheduledTask) {
	return task;
}

export function coexistAutomation(
	window: BrowserWindow,
	cwd: string,
	modelKey: string,
	endpoint: string,
	signal: AbortSignal,
	verify: () => void,
) {
	const approved = new Map<string, ReturnType<typeof version>>();
	signal.addEventListener("abort", () => approved.clear(), { once: true });
	function scheduled(task: ScheduledTask) {
		return (
			task.enabled &&
			!signal.aborted &&
			!window.isDestroyed() &&
			isDeepStrictEqual(approved.get(task.id), version(task))
		);
	}
	const authorize: AutomationAuthority = async ({ task, trigger, modelKey: requested }, select, cancelled) => {
		verify();
		const target = task.runTarget;
		if (
			!select ||
			window.isDestroyed() ||
			requested !== modelKey ||
			!isAutomationRunTarget(target) ||
			target.projectCwd !== cwd ||
			task.suspendedReason ||
			task.notification !== undefined ||
			task.notifyClaw ||
			!isAutomationSchedule(task.schedule) ||
			!isValidSchedule(task.schedule) ||
			(task.model !== undefined &&
				(!isAutomationModel(task.model) ||
					task.model.key !== modelKey ||
					(task.model.reasoning !== undefined && task.model.reasoning !== "off"))) ||
			typeof task.prompt !== "string" ||
			!task.prompt.trim() ||
			task.prompt.length > 2048 ||
			typeof task.name !== "string" ||
			task.name.length > 128 ||
			typeof task.enabled !== "boolean"
		)
			throw new Error(mainT("runtime.automationUnsupported"));
		const path = target.mode === "same-session" ? target.sessionPath : null;
		let repeat = false;
		if (trigger === "manual") {
			approved.delete(task.id);
			const choice = await dialog.showMessageBox(window, {
				type: "question",
				message: mainT("runtime.automationConfirm"),
				detail: mainT("runtime.automationScope", {
					cwd,
					model: modelKey,
					endpoint,
					name: JSON.stringify(task.name),
					prompt: JSON.stringify(task.prompt),
					schedule:
						task.schedule.kind === "interval"
							? mainT("automation:schedule.intervalMinutes", { minutes: task.schedule.everyMinutes })
							: task.schedule.kind === "once"
								? new Date(task.schedule.at).toLocaleString()
								: automationScheduleToCron(task.schedule),
					target:
						path ?? mainT(target.mode === "same-session" ? "runtime.automationBind" : "runtime.automationNew"),
				}),
				buttons: [mainT("runtime.automationRun"), mainT("runtime.automationCancel")],
				cancelId: 1,
				defaultId: 1,
				...(task.enabled && { checkboxLabel: mainT("runtime.automationRepeat"), checkboxChecked: false }),
				signal: AbortSignal.any([signal, cancelled]),
			});
			if (choice.response !== 0 || window.isDestroyed()) throw new Error(mainT("runtime.automationDenied"));
			repeat = task.enabled && choice.checkboxChecked;
		} else if (!scheduled(task)) throw new Error(mainT("runtime.automationDenied"));
		const stored = (await loadTasks()).filter((item) => item.id === task.id);
		if (stored.length !== 1 || !isDeepStrictEqual(stored[0], task))
			throw new Error(mainT("runtime.automationDenied"));
		verify();
		cancelled.throwIfAborted();
		const selected = await select();
		return {
			family: selected.id,
			executionMode: "full-access",
			signal,
			release: selected.release,
			onSuccess: repeat
				? (bound: ScheduledTask) => {
						if (!signal.aborted && !window.isDestroyed()) approved.set(task.id, structuredClone(version(bound)));
					}
				: undefined,
		};
	};
	return { authorize, scheduled };
}
export type CoexistAutomation = ReturnType<typeof coexistAutomation>;
