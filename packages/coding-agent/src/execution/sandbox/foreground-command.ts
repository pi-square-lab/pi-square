import { isAbsolute } from "node:path";
import type { RuntimeToolResult } from "@pi-square/runtime-core/kernel";
import type { CodingAgentSandboxToolSet } from "../../composition/contracts/session-execution-environment.js";
import { APPROVAL_TIMEOUT_MS } from "./permission-policy.js";
import { wrapShellPermissionGuard } from "./tool-utils.js";

type Platform = "win32" | "linux" | "darwin";

export interface CodingAgentSandboxCommandOptions {
	readonly cwd: string;
	readonly sessionId: string;
	readonly turnId: string;
	readonly toolCallId: string;
	readonly command: string;
	readonly timeout: number;
	/** 受信宿主独占的前台沙箱工具集；平台负责禁网和隔离环境，不接受 Worker 传入的实现。 */
	readonly toolSet: CodingAgentSandboxToolSet & { readonly hostServices: { readonly platform: Platform } };
	/** 仅用于等待本次审批和启动前校验。 */
	readonly signal: AbortSignal;
	approve(
		request: Readonly<{ command: string; cwd: string; platform: Platform; timeout: number }>,
		signal: AbortSignal,
	): Promise<boolean>;
	revalidate(): boolean;
}

export interface PreparedCodingAgentSandboxCommand {
	/** 原操作的执行信号，不能沿用有独立超时的审批信号。 */
	execute(signal: AbortSignal): Promise<RuntimeToolResult>;
}

/** 仅签发本次物理调用。原命令守卫与平台在实际启动前共同复核同一份准备结果。 */
export async function prepareCodingAgentSandboxCommand(
	options: CodingAgentSandboxCommandOptions,
): Promise<PreparedCodingAgentSandboxCommand | undefined> {
	const { cwd, sessionId, turnId, toolCallId, command, timeout, toolSet, signal, revalidate } = options;
	const host = toolSet.hostServices;
	const { platform } = host;
	const deadline = Date.now() + APPROVAL_TIMEOUT_MS;
	const valid = () => !signal.aborted && Date.now() < deadline && host.platform === platform && revalidate() === true;
	signal.throwIfAborted();
	if (
		!isAbsolute(cwd) ||
		!sessionId ||
		!turnId ||
		!toolCallId ||
		!command.trim() ||
		command.includes("\0") ||
		"run_in_background" in options ||
		!Number.isInteger(timeout) ||
		timeout < 1 ||
		timeout > 45 ||
		!["win32", "linux", "darwin"].includes(platform) ||
		!valid()
	)
		return;
	const prepared = host.prepareCommand?.(command);
	if (
		!prepared ||
		prepared.cwd !== cwd ||
		!prepared.command.trim() ||
		host.collectShellWritePermissionRequests(prepared.command, cwd).length
	)
		return;

	// 不在审批后重新按路径或命令创建许可，也不从会话缓存领取额外的写根。
	const guarded = wrapShellPermissionGuard(toolSet.command.tool, {
		cwd,
		getSessionId: () => (valid() ? sessionId : undefined),
		authorization: { isAvailable: () => false, request: async () => "deny" },
		toolSet: {
			...toolSet,
			hostServices: { ...host, prepareCommand: () => prepared, findSessionGrant: () => undefined },
		},
	});
	const allowed = await options.approve(Object.freeze({ command: prepared.command, cwd, platform, timeout }), signal);
	signal.throwIfAborted();
	if (allowed !== true || !valid()) return;
	let used = false;
	return {
		async execute(active) {
			if (used) throw new Error("Sandbox command permit already used");
			used = true;
			return guarded.execute({ sessionId, turnId, toolCallId, input: { command, timeout }, signal: active });
		},
	};
}
