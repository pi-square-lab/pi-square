import type { RuntimeHostSessionBackend } from "@pi-square/runtime-core";
import type { createDurableProcesses } from "@pi-square/runtime-node/durable";
import { mainT } from "../i18n/index.js";

export type ConfirmInterruptedTool = (
	operationId: string,
	toolName: string,
	status: "succeeded" | "failed",
	signal: AbortSignal,
) => Promise<boolean>;

/** 不重写工具历史；每次只核销一份原 Host 明确确认的回执。 */
export function withMcpRecovery(
	group: ReturnType<typeof createDurableProcesses>,
	confirm: (operationId: string, command?: "completed" | "failed") => Promise<boolean>,
	verify: () => void,
	confirmInterrupted?: ConfirmInterruptedTool,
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
			let checking = false;
			async function check() {
				if (checking) throw new Error(mainT("runtime.mcpBlocked"));
				checking = true;
				let confirmed = false;
				try {
					for (;;) {
						current();
						const receipt = await group.reconcile(epoch, undefined, sessionId);
						current();
						if (!receipt) return confirmed;
						const { operationId, status, acceptance, toolName } = receipt;
						if (status !== "cancelled" && status !== "succeeded" && status !== "failed")
							throw new Error(mainT("runtime.mcpBlocked"));
						let proceed = false;
						if (status === "succeeded" && acceptance && connection) {
							const actual = await group.commandTask(sessionId, connection, "command.inspect", {
								operationId,
								...acceptance,
							});
							current();
							if (actual.status !== "unconfirmed") proceed = await confirm(operationId, actual.status);
						} else if (status === "cancelled") proceed = await confirm(operationId);
						else if (toolName && confirmInterrupted && connection)
							proceed = await confirmInterrupted(operationId, toolName, status, connection);
						if (!proceed) throw new Error(mainT("runtime.mcpBlocked"));
						current();
						await group.reconcile(epoch, { operationId, status }, sessionId);
						confirmed = true;
					}
				} finally {
					checking = false;
				}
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
