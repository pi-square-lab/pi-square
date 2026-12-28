import { classifyAgentCliIntent } from "./agent-cli-intent.js";
import { type RunAgentRuntimeCliOptions, runAgentRuntimeCli } from "./agent-runtime-selection.js";
import { installRpcStdoutGuard } from "./rpc/rpc-stdout-guard.js";

export type RunAgentCliOptions = Pick<RunAgentRuntimeCliOptions, "htmlExporter"> & {
	/** 顶层只允许受信宿主显式绑定 Worker；混合目录的旧格式执行仍走专用装配入口。 */
	readonly durable?: Pick<NonNullable<RunAgentRuntimeCliOptions["durable"]>, "runtime" | "createSessionId"> & {
		readonly newSessions?: "durable";
	};
};

// 通用 parser 的发现阶段会忽略未知开关，显式 -e 还会在 bootstrap 内加载。
// 受管入口只校验允许的语法，实际会话、场景和模式仍由原 parser 与 Host 解析。
function boundArguments(args: readonly string[]) {
	const normalized = args.flatMap((arg) => (/^--mode=(rpc|text|json)$/.test(arg) ? ["--mode", arg.slice(7)] : arg));
	for (const [index, arg] of normalized.entries()) {
		if (!arg.startsWith("-")) continue;
		if (
			[
				"--print",
				"-p",
				"--continue",
				"-c",
				"--enable-host-bridge",
				"--verbose",
				"--no-extensions",
				"-ne",
				"--no-themes",
			].includes(arg)
		)
			continue;
		const value = normalized[index + 1];
		if (["--session-dir", "--session", "--scenario"].includes(arg) && value?.trim() && !value.startsWith("-"))
			continue;
		if (arg === "--mode" && ["text", "json", "rpc"].includes(value)) continue;
		throw new Error("Unsupported argument for a bound Durable Worker");
	}
	return ["--no-extensions", ...normalized];
}

export async function runAgentCli(args: readonly string[], options: RunAgentCliOptions = {}): Promise<void> {
	const intent = classifyAgentCliIntent(args);
	const { durable } = options;
	if (durable) {
		if (durable.newSessions !== undefined && durable.newSessions !== "durable")
			throw new Error("Bound agent commands require Durable sessions");
		if (intent === "control") throw new Error("Unsupported command for a bound Durable Worker");
		args = boundArguments(args);
	}
	const guard = intent === "rpc" ? installRpcStdoutGuard() : undefined;
	try {
		await runAgentRuntimeCli(
			args,
			durable ? { ...options, durable: { ...durable, newSessions: "durable", workerOnly: true } } : options,
		);
	} finally {
		guard?.restore();
	}
}
