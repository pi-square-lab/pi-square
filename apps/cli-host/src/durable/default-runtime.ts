import { randomUUID } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { Api, Model } from "@pi-square/ai";
import type { CodingAgentBootstrap } from "@pi-square/coding-agent/bootstrap";
import { runtimeError } from "@pi-square/runtime-core";
import { listBoundDurableSessions } from "@pi-square/runtime-pi-durable";
import { cliProxyPolicy } from "../model-network.js";
import { SessionCompatibilityError } from "../session-compatibility-error.js";
import { bindCliText, startCliTextRuntime } from "./cli-runtime.js";

/** 普通入口只为当前模型与目录签发一个短期文本租约；不从历史反推凭据、工具或主体。 */
export async function startDefaultCliRuntime(
	bootstrap: CodingAgentBootstrap,
	directory: string,
	entries: string,
	model: Model<Api>,
	imText: boolean,
) {
	const { parsed, cwd, agentDir, modelRegistry } = bootstrap;
	const path = parsed.session;
	function unavailable(): never {
		if (!path) throw new Error("No authorized Durable session to continue");
		throw new SessionCompatibilityError({
			kind: "session-incompatible",
			status: "not-representable",
			errorCode: "session_incompatible",
			sourcePath: path,
		});
	}
	if (path !== undefined && (dirname(dirname(path)) !== directory || basename(path) !== "session.sqlite"))
		unavailable();
	if ((await realpath(entries)) !== entries) throw new Error("Invalid CLI Worker directory");
	for (const name of ["text-host.mjs", "text-worker.mjs"]) {
		const entry = await lstat(join(entries, name));
		if (!entry.isFile() || entry.nlink !== 1) throw new Error("Invalid CLI Worker entry");
	}
	const lease = new AbortController();
	const agentId = imText ? "im-claw" : "cli";
	const subject = JSON.stringify(["pi-square.cli/1", agentDir, agentId, cwd, directory]);
	const policy = cliProxyPolicy(process.env);
	const binding = (family: string) => ({
		executionMode: "sandbox" as const,
		directory,
		entries,
		model,
		cliText: true as const,
		imText: imText ? (true as const) : undefined,
		scope: { cwd, subject, agentId, family, revision: "text-only/1" },
		leases: new Map([[family, lease.signal]]),
		resolveCredential: async (signal: AbortSignal) => {
			signal.throwIfAborted();
			lease.signal.throwIfAborted();
			return modelRegistry.getApiKey(model);
		},
		proxy: policy.proxy,
		useProxy: policy.useProxy?.(model.provider),
	});
	let sessionPath: string | undefined;
	let sessionId: string;
	if (path || parsed.continue) {
		// 只读核实应用身份与授权，锁定本次选择；正式挂接必须再次核对同一个路径和族。
		const options = binding("lookup");
		const { scope } = bindCliText(options);
		const rows = await listBoundDurableSessions(directory, scope, {
			ownershipOnly: !!path,
			onUnavailable(issue) {
				if (issue.reason === "busy") throw runtimeError("SESSION_LOCKED", "Durable family already owned", false);
				throw new Error(`Durable session ownership unavailable (${issue.reason})`);
			},
		});
		const row = rows.find((item) => item.bound && item.id === item.familyId && (!path || item.path === path));
		if (!row) unavailable();
		sessionId = row.id;
		sessionPath = row.path;
	} else sessionId = randomUUID();
	const runtime = await startCliTextRuntime({ ...binding(sessionId), resumeOnly: sessionPath ? true : undefined });
	return {
		runtime,
		sessionId,
		sessionPath,
		async close() {
			lease.abort();
			await runtime.close();
		},
	};
}
