import { lstatSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, win32 } from "node:path";
import { type PreparedCodingAgentSandboxCommand, prepareCodingAgentSandboxCommand } from "@pi-square/coding-agent/host";
import {
	CommandExecutionError,
	createNodeCommandSession,
	createNodeSandboxCodingToolEnvironment,
	truncateTail,
} from "@pi-square/runtime-node/coding";
import type { DurableProcessScope, OperationIdentity, OperationOutcome } from "@pi-square/runtime-node/durable";
import { isDeniedSandboxPath, isPathInsideRoot } from "@pi-square/runtime-node/sandbox";
import { z } from "zod";
import { boundFileDigest } from "./workspace-tools.js";

const localPath = z
	.string()
	.regex(/^[a-z]:\\/i)
	.refine((path) => !path.includes("\0") && win32.resolve(path) === path);
export const workspaceCommandSchema = z.strictObject({
	background: z.literal(true).optional(),
	windowsSandboxHostPath: localPath.refine((path) => win32.basename(path) === "pi-square-windows-sandbox-host.exe"),
	shellPath: localPath.refine((path) => /^(pwsh|powershell)\.exe$/i.test(win32.basename(path))),
});
export type WorkspaceCommand = z.infer<typeof workspaceCommandSchema>;

function binary(path: string) {
	const stat = lstatSync(path, { bigint: true });
	if (!stat.isFile() || !stat.ino || realpathSync.native(path) !== path) throw new Error("Invalid command binary");
	return [stat.dev, stat.ino, stat.birthtimeNs, stat.ctimeNs, stat.mtimeNs, stat.size].join(":");
}

// 不把执行器的完整日志路径、调试信息或非文本结果交给 Worker。
function output(text: string, details: unknown, exitCode?: number) {
	const note = "[Output truncated]\n";
	const truncation = details && typeof details === "object" && "truncation" in details && details.truncation;
	const clipped =
		truncation && typeof truncation === "object" && "content" in truncation && typeof truncation.content === "string"
			? truncation.content
			: undefined;
	// 截断片段不含执行器附加的退出状态和临时文件名，只补回已确认的退出码。
	const suffix = exitCode !== undefined ? `\n\nCommand exited with code ${exitCode}` : "";
	const tail = truncateTail(clipped === undefined ? text : clipped + suffix, {
		maxBytes: 16384 - Buffer.byteLength(note),
	});
	return clipped !== undefined || tail.truncated ? note + tail.content : text;
}

async function run(permit: PreparedCodingAgentSandboxCommand, signal: AbortSignal): Promise<OperationOutcome> {
	try {
		const result = await permit.execute(signal);
		const [block] = result.content;
		if (signal.aborted || result.content.length !== 1 || block?.type !== "text") return { status: "unknown" };
		return { status: result.isError ? "failed" : "succeeded", output: output(block.text, result.details) };
	} catch (error) {
		// 不能根据 stderr 内容判断命令是否结束。只有执行器提供的真实非零退出码才表示已知失败。
		if (
			!signal.aborted &&
			error instanceof CommandExecutionError &&
			error.exitCode &&
			Number.isInteger(error.exitCode)
		)
			return { status: "failed", output: output(error.message, error.details, error.exitCode) };
		return { status: "unknown" };
	}
}

/** 只在命令专用 Host 装配。临时目录由 Main 显式创建和回收，不能从宿主默认目录推断。 */
export function bindWorkspaceCommand(
	cwd: string,
	directory: string,
	command: WorkspaceCommand,
	commandTempRoot: string,
) {
	if (
		process.platform !== "win32" ||
		process.env.PI_SQUARE_DURABLE_ROLE !== "host" ||
		!process.send ||
		!process.connected
	)
		throw new Error("Expected an isolated Windows command Host");
	const { windowsSandboxHostPath, shellPath } = workspaceCommandSchema.parse(command);
	const temp = localPath.parse(commandTempRoot);
	const system = localPath.parse(process.env.SystemRoot);
	const helpers = dirname(windowsSandboxHostPath);
	const paths = [
		windowsSandboxHostPath,
		join(helpers, "pi-square-windows-sandbox-setup.exe"),
		join(helpers, "pi-square-command-runner.exe"),
		shellPath,
	];
	if (
		!temp.split("\\").some((part) => /^pi-square(?:-|$)/i.test(part)) ||
		/^pi-square$/i.test(basename(temp)) ||
		isPathInsideRoot(homedir(), temp) ||
		isDeniedSandboxPath(temp) ||
		[cwd, directory].some((root) => isPathInsideRoot(temp, root) || isPathInsideRoot(root, temp)) ||
		isPathInsideRoot(directory, cwd) ||
		paths.some((path) => [cwd, temp, directory].some((root) => isPathInsideRoot(path, root)))
	)
		throw new Error("Invalid isolated command directories");
	const binaries = paths.map(binary);
	const identity = boundFileDigest(temp, "command-temp");
	// 仅专属子进程使用隔离临时根，命令输出不写完整日志。
	process.env.TMPDIR = process.env.TEMP = process.env.TMP = temp;
	const current = () =>
		tmpdir() === temp &&
		identity === boundFileDigest(temp, "command-temp") &&
		paths.every((path, i) => binary(path) === binaries[i]);
	return (session: DurableProcessScope) => {
		if (!current() || session.cwd !== cwd) throw new Error("Retired command binding");
		const sessionId = session.family;
		const commandSession = createNodeCommandSession({ cwd, sessionId, enableBackgroundTasks: false });
		try {
			const toolSet = createNodeSandboxCodingToolEnvironment({
				cwd,
				platform: "win32",
				windowsSandboxHostPath,
				commandSession,
				isolatedWindowsCommand: true,
				isolatedWindowsTempRoot: temp,
				resolveShell: () => ({
					executable: shellPath,
					args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"],
					commandPrefix: "",
				}),
				environment: () => ({ SystemRoot: system, PATH: join(system, "System32") }),
				editPathPolicy: { getRejectionReason: () => "No command file adapter" },
				writePathPolicy: { getRejectionReason: () => "No command file adapter" },
			});
			if (toolSet?.hostServices.platform !== "win32" || toolSet.hostServices.isolatedWindowsCommand !== true)
				throw new Error("Isolated Windows command Host unavailable");
			const permits = new WeakMap<OperationIdentity, PreparedCodingAgentSandboxCommand>();
			return {
				async approve(
					key: OperationIdentity,
					input: { command: string; timeout: number },
					signal: AbortSignal,
					authorize: () => boolean,
					confirm: () => Promise<boolean>,
				) {
					const permit = await prepareCodingAgentSandboxCommand({
						cwd,
						sessionId,
						turnId: key.taskId,
						toolCallId: key.callId,
						command: input.command,
						timeout: input.timeout,
						signal,
						toolSet,
						revalidate: () => authorize() && current(),
						// S1 会纠正部分引号中的路径；最后的实际命令必须与审批摘要逐字相同。
						async approve(actual) {
							return (
								actual.platform === "win32" &&
								actual.cwd === cwd &&
								actual.command === input.command &&
								actual.timeout === input.timeout &&
								confirm()
							);
						},
					});
					if (!permit) return false;
					permits.set(key, permit);
					return true;
				},
				take(key: OperationIdentity) {
					const permit = permits.get(key);
					if (!permit) return;
					permits.delete(key);
					return (signal: AbortSignal) => run(permit, signal);
				},
				close: () => commandSession.dispose(),
			};
		} catch (error) {
			commandSession.dispose();
			throw error;
		}
	};
}
