import { createNodeFileReadSession, createReadTool } from "@tengen/runtime-node/coding";
import {
	createDurableApprovalGate,
	createOperationHost,
	type DurablePeer,
	type DurableProcessScope,
	type HostConnection,
	operationDigest,
} from "@tengen/runtime-node/durable";

export function managedRead(
	directory: string,
	scope: DurableProcessScope,
	target: string,
	file: string,
	provision: boolean,
) {
	if (`file:read:${operationDigest([scope.cwd, file])}` !== target) throw new Error("Invalid project file binding");
	const digest = operationDigest({});
	const approvals = createDurableApprovalGate(
		(identity, item) => item.revision === identity.revision && item.target === target && item.digest === digest,
	);
	// 只有第一次显式开通可以创建收据库。换代、重开和回调失败都不能补建。
	createOperationHost({
		...scope,
		directory,
		provision,
		epoch: 1,
		currentEpoch: () => 1,
		authorize: () => false,
		async execute() {
			throw new Error("Provisioning only");
		},
	}).close();
	return {
		approvals,
		attach(epoch: number, control: DurablePeer, session: DurableProcessScope): HostConnection {
			const files = createNodeFileReadSession({ cwd: session.cwd, sessionId: session.family });
			const reader = createReadTool(session.cwd, files.sandbox);
			const operations = createOperationHost({
				...session,
				directory,
				epoch,
				currentEpoch: () => (control.signal.aborted ? -1 : epoch),
				signal: control.signal,
				authorize: (key) => key.target === target && key.digest === digest,
				approve: (key, _, signal) => approvals.request(control, session, key, signal),
				async execute(key, _, signal) {
					try {
						const grant = await files.prepareRead(file, session.cwd, session.family, signal);
						const result = await grant.run(
							() =>
								reader.execute({
									sessionId: session.family,
									turnId: key.taskId,
									toolCallId: key.callId,
									input: { path: file },
									signal,
								}),
							() => !control.signal.aborted,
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
						// 只有无副作用的读取可在异常时明确失败，不返回系统路径或底层错误。
						return { status: signal.aborted ? "cancelled" : "failed" };
					}
					return { status: signal.aborted ? "cancelled" : "failed" };
				},
			});
			return {
				handlers: {
					"operation.start": ({ input, ...key }) => operations.start(key, input),
					"operation.get": (key, ctx) => operations.get(key, ctx.signal),
					"operation.cancel": (key, ctx) => operations.cancel(key, ctx.signal),
				},
				close() {
					operations.close();
					files.dispose();
				},
			};
		},
	};
}
