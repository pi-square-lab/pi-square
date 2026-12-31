import type { RuntimeHost } from "@pi-square/runtime-core";
import { DesktopRuntimeController, type DesktopRuntimeHealth } from "@pi-square/runtime-desktop";
import { app } from "electron";
import { createDesktopRuntimeComposition } from "./agent-runtime/composition.js";
import type { DesktopRuntimeHost } from "./agent-runtime/desktop-runtime-host.js";
import { collectDurableControlSummary } from "./agent-runtime/durable-control-summary.js";
import type { DesktopDurableProject } from "./agent-runtime/durable-project.js";
import { getAppLogger } from "./logger.js";

// 进程级共享 RuntimeHost：session IPC、定时任务与批量任务必须复用同一实例，
// 避免同一进程重复申请 Session 文件锁。
let selectedProject: DesktopDurableProject | undefined;
let finishDiagnostics: ReturnType<typeof collectDurableControlSummary> | undefined;
let interactive = false;
const desktopRuntime = new DesktopRuntimeController(() =>
	createDesktopRuntimeComposition(selectedProject, interactive),
);

export function enableInteractiveProjects() {
	if (selectedProject || interactive || desktopRuntime.peek()) throw new Error("Desktop runtime already configured");
	interactive = true;
	finishDiagnostics = collectDurableControlSummary();
}

export function bindSharedRuntimeProject(project: DesktopDurableProject) {
	if (interactive || selectedProject || desktopRuntime.peek()) throw new Error("Desktop runtime already configured");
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

/** 删除和改名只认当前宿主已核实的目录项，不从调用者给定的路径反推工作区。 */
export async function resolveSharedManagedSession(path: string) {
	const runtime: RuntimeHost & Partial<Pick<DesktopRuntimeHost, "resolveManagedSession">> = getSharedRuntime();
	return runtime.resolveManagedSession?.(path);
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
