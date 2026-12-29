import { dirname, join } from "node:path";
import { desktopDurableEntries } from "../agent-runtime/durable-entries.js";
import type { CodingAgentSpec } from "./host-protocol.js";

export interface BuildCodingAgentSpecOptions {
	agentModel?: { provider: string; model: string; reasoningLevel?: string };
}

/** 开发和打包态都由当前 Electron 以 Node 模式运行随包 RPC，不在用户工作区找脚本。 */
export function buildCodingAgentSpec({ agentModel }: BuildCodingAgentSpecOptions = {}): CodingAgentSpec {
	const entries = desktopDurableEntries();
	const prefixArgs = [join(entries, "agent-rpc-cli.mjs")];
	if (agentModel) {
		prefixArgs.push("--provider", agentModel.provider, "--model", agentModel.model);
		if (agentModel.reasoningLevel) prefixArgs.push("--thinking", agentModel.reasoningLevel);
	}
	prefixArgs.push("--scenario", "im-claw");
	return { bin: process.execPath, packageDir: dirname(entries), prefixArgs, runAsNode: true };
}
