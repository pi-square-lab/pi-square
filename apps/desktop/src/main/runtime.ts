import type { RuntimeHost } from "@tengen/runtime-core";
import { DesktopRuntimeController, type DesktopRuntimeHealth } from "@tengen/runtime-desktop";
import { app } from "electron";
import { createDesktopRuntimeComposition } from "./agent-runtime/composition.js";
import { collectDurableControlSummary } from "./agent-runtime/durable-control-summary.js";
import type { DesktopDurableProject } from "./agent-runtime/durable-project.js";
import { getAppLogger } from "./logger.js";

// 进程级共享 RuntimeHost：session IPC、定时任务与批量任务必须复用同一实例，
// 避免同一进程重复申请 Session 文件锁。
let selectedProject: DesktopDurableProject | undefined;
let finishDiagnostics: ReturnType<typeof collectDurableControlSummary> | undefined;
const desktopRuntime = new DesktopRuntimeController(() => createDesktopRuntimeComposition(selectedProject));

export function bindSharedRuntimeProject(project: DesktopDurableProject) {
	if (selectedProject || desktopRuntime.peek()) throw new Error("Desktop runtime already configured");
	selectedProject = project;
	finishDiagnostics = collectDurableControlSummary();
}

export function peekSharedRuntime(): RuntimeHost | null {
	return desktopRuntime.peek();
}

export function getSharedRuntimeHealth(): DesktopRuntimeHealth {
	return desktopRuntime.health();
}

export function getSharedRuntime(): RuntimeHost {
	return desktopRuntime.get();
}

export function beginSharedRuntimeShutdown(): void {
	desktopRuntime.beginShutdown();
}

export async function disposeSharedRuntime(): Promise<void> {
	try {
		await desktopRuntime.dispose();
	} finally {
		const finish = finishDiagnostics;
		finishDiagnostics = undefined;
		if (finish) {
			const summary = finish();
			getAppLogger("agent-runtime").info("Durable control summary", { ...summary, appVersion: app.getVersion() });
		}
	}
}
