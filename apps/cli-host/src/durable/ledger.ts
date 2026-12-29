import { resolve } from "node:path";
import {
	readDurableHostInput,
	readDurableWorkerInput,
	serveDurableHost,
	serveDurableWorker,
} from "@pi-square/runtime-node/durable";
import { createDurableLedgerBackend } from "@pi-square/runtime-pi-durable";
import { z } from "zod";

const path = z
	.string()
	.min(1)
	.refine((value) => !value.includes("\0") && resolve(value) === value);
const scopeSchema = z.strictObject({
	family: z.uuid(),
	cwd: path,
	agentId: z.literal("team-coordination"),
	subject: z.string().regex(/^[0-9a-f]{64}$/),
	revision: z.string().regex(/^[0-9a-f]{64}$/),
});

/** 同一独立入口只接受监督器签发的角色。无模型、工具、宿主操作或用户命令入口。 */
export async function run() {
	const role = process.env.PI_SQUARE_DURABLE_ROLE;
	if (!process.connected || process.argv.length !== 2 || (role !== "host" && role !== "worker"))
		throw new Error("Expected private ledger IPC");
	const bytes = await (role === "host" ? readDurableHostInput() : readDurableWorkerInput());
	try {
		const input: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
		if (role === "host") {
			serveDurableHost(scopeSchema.parse(input), {
				attach: () => ({ handlers: {}, close() {} }),
				async dispose() {},
			});
			return;
		}
		const { scope, directory } = z.strictObject({ scope: scopeSchema, directory: path }).parse(input);
		serveDurableWorker(scope, {
			ledger: true,
			createBackend: (host) =>
				createDurableLedgerBackend({
					directory,
					cwd: scope.cwd,
					agentId: scope.agentId,
					sessionId: scope.family,
					revision: scope.revision,
					signal: host.signal,
				}),
		});
	} catch {
		// 解析错误可能回显私有输入，不能直接送到进程日志。
		throw new Error("Invalid private ledger binding");
	} finally {
		bytes.fill(0);
	}
}
