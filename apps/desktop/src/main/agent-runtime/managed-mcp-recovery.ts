import type { RuntimeHostSessionBackend } from "@tengen/runtime-core";
import type { createDurableProcesses } from "@tengen/runtime-node/durable";
import { mainT } from "../i18n/index.js";

/** 对账不重写工具历史。只有同一挂接上明确取消的操作能凭用户确认解除停发。 */
export function withMcpRecovery(
	group: ReturnType<typeof createDurableProcesses>,
	confirm: (operationId: string) => Promise<boolean>,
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
				if (receipt.status !== "cancelled" || !(await confirm(receipt.operationId)))
					throw new Error(mainT("runtime.mcpBlocked"));
				current();
				await group.reconcile(epoch, { operationId: receipt.operationId, status: "cancelled" }, sessionId);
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
