import type { RuntimeHostSessionBackend } from "@tengen/runtime-core";
import type { createDurableProcesses } from "@tengen/runtime-node/durable";
import { mainT } from "../i18n/index.js";

/** 不重写工具历史；仅确认取消或独立受理且经 Host 复核终态的后台命令。 */
export function withMcpRecovery(
	group: ReturnType<typeof createDurableProcesses>,
	confirm: (operationId: string, command?: "completed" | "failed") => Promise<boolean>,
	verify: () => void,
): RuntimeHostSessionBackend {
	return {
		async createAssembly(request) {
			const assembly = await group.backend.createAssembly(request);
			const {
				lifecycle: { sessionId },
				corePorts,
				queueController: queue,
			} = assembly;
			const { turnControl: turn } = corePorts;
			const connection = group.hostConnection(sessionId);
			const epoch = group.workerStatus()[group.workerIndex(sessionId)].epoch;
			function current() {
				if (!connection || connection.aborted || connection !== group.hostConnection(sessionId))
					throw new Error(mainT("runtime.mcpBlocked"));
				verify();
			}
			async function check() {
				current();
				const receipt = await group.reconcile(epoch, undefined, sessionId);
				if (!receipt) return false;
				current();
				const { operationId, status, acceptance } = receipt;
				let command: "completed" | "failed" | undefined;
				if (status === "succeeded" && acceptance && connection) {
					const actual = await group.commandTask(sessionId, connection, "command.inspect", {
						operationId,
						...acceptance,
					});
					current();
					if (actual.status === "unconfirmed") throw new Error(mainT("runtime.mcpBlocked"));
					command = actual.status;
				} else if (status !== "cancelled") throw new Error(mainT("runtime.mcpBlocked"));
				if (!(await confirm(operationId, command))) throw new Error(mainT("runtime.mcpBlocked"));
				current();
				await group.reconcile(epoch, { operationId, status }, sessionId);
				return true;
			}
			return {
				...assembly,
				corePorts: {
					...corePorts,
					turnControl: {
						...turn,
						async prompt(input) {
							if (
								!assembly.executionController.isBusy() &&
								(await check()) &&
								queue &&
								!queue.readPendingMessageCount()
							)
								await queue.resumeQueue();
							return turn.prompt(input);
						},
					},
				},
				queueController: queue && {
					...queue,
					async resumeQueue() {
						await check();
						return queue.resumeQueue();
					},
				},
			};
		},
	};
}
