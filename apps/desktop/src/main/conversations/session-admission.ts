import { isAbsolute, resolve } from "node:path";
import type { RuntimeHost } from "@pi-square/runtime-core";
import type { BrowserWindow } from "electron";
import type { SessionAdmissionRequest, SessionAdmissionResult } from "../../shared/session-admission.js";
import type { DesktopRuntimeHost } from "../agent-runtime/desktop-runtime-host.js";
import { DEFAULT_CONVERSATION_CWD } from "../config/desktop-config-store.js";
import { withAdmissionWindow } from "./admission-window.js";

function isTarget(value: unknown): value is SessionAdmissionRequest {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	if (!Object.keys(value).every((key) => ["cwd", "scenario", "sessionPath", "modelKey"].includes(key))) return false;
	if ("modelKey" in value && value.modelKey !== undefined) {
		const key = value.modelKey;
		if (typeof key !== "string" || key.length > 256 || /\p{Cc}/u.test(key)) return false;
		const [provider, id, ...rest] = key.split("/");
		if (
			!provider?.trim() ||
			!id?.trim() ||
			rest.length ||
			("sessionPath" in value && value.sessionPath !== undefined)
		)
			return false;
	}
	if (!("cwd" in value) || typeof value.cwd !== "string" || !value.cwd.trim()) return false;
	if (
		!("scenario" in value) ||
		value.scenario !== (value.cwd === DEFAULT_CONVERSATION_CWD ? "conversation" : "project")
	)
		return false;
	if ("sessionPath" in value && value.sessionPath !== undefined) {
		const path = value.sessionPath;
		if (
			typeof path !== "string" ||
			!isAbsolute(path) ||
			resolve(path) !== path ||
			path.toLowerCase().endsWith(".jsonl")
		)
			return false;
	}
	return true;
}

/** 准备只确认本次启动的目标范围；打开历史时仍须凭原路径重新查权。 */
export async function prepareSessionAdmission(
	runtime: RuntimeHost & Partial<Pick<DesktopRuntimeHost, "prepareInteractiveProject">>,
	target: unknown,
	owner: () => BrowserWindow | null,
	release: (id: string) => Promise<void>,
): Promise<SessionAdmissionResult> {
	if (!isTarget(target) || !runtime.prepareInteractiveProject) return { status: "blocked", reason: "invalid-project" };
	return runtime.prepareInteractiveProject(
		target.cwd,
		async () => {
			const { chooseInteractiveProject } = await import("../agent-runtime/coexist-project.js");
			const window = owner();
			if (!window || window.isDestroyed()) return;
			return withAdmissionWindow(window, target.cwd, (ask) =>
				chooseInteractiveProject(window, target.cwd, ask, target.modelKey),
			);
		},
		release,
		target.modelKey,
	);
}
