import { join } from "node:path";
import { createReadTool, type NodeFileReadSession, type NodePreparedRead } from "@pi-square/runtime-node/coding";
import type { DurableProcessScope, OperationIdentity, OperationOutcome } from "@pi-square/runtime-node/durable";

export function managedRead(
	files: NodeFileReadSession,
	session: DurableProcessScope,
	file: string,
	root = session.cwd,
) {
	const reader = createReadTool(root, files.sandbox);
	const path = join(root, file);
	// OperationHost 向审批与执行交付同一冻结身份。不能在用户批准后再按文件名取得新的许可。
	const grants = new WeakMap<OperationIdentity, NodePreparedRead>();
	return {
		async prepare(key: OperationIdentity, signal: AbortSignal) {
			const grant = await files.prepareRead(file, root, session.family, signal);
			const { allowed, targetPath, targetBoundary } = grant.access;
			if (!allowed || targetPath !== path || targetBoundary !== path) return false;
			grants.set(key, grant);
			return true;
		},
		async execute(key: OperationIdentity, signal: AbortSignal): Promise<string | OperationOutcome> {
			const grant = grants.get(key);
			if (!grant) return { status: "failed" };
			grants.delete(key);
			try {
				const result = await grant.run(
					() =>
						reader.execute({
							sessionId: session.family,
							turnId: key.taskId,
							toolCallId: key.callId,
							input: { path: file },
							signal,
						}),
					() => !signal.aborted,
				);
				const block = result.content[0];
				if (
					!result.isError &&
					result.content.length === 1 &&
					block?.type === "text" &&
					Buffer.byteLength(block.text) <= 16384
				)
					return block.text;
			} catch {
				// 无副作用的读取可以明确失败；不向模型返回系统路径或底层错误。
				return { status: signal.aborted ? "cancelled" : "failed" };
			}
			return { status: signal.aborted ? "cancelled" : "failed" };
		},
	};
}
