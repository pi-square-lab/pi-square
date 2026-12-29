import {
	createDurableApprovalGate,
	createDurablePageOperationHost,
	type DurablePeer,
	type DurableProcessScope,
	type HostConnection,
	type OperationIdentity,
	operationDigest,
} from "@pi-square/runtime-node/durable";
import { isDurableFamilyReserved } from "@pi-square/runtime-pi-durable";
import { contentSummary, type textScope } from "./text-binding.js";

export async function managedPageOperation(binding: ReturnType<typeof textScope>, provision: boolean) {
	const { contentTarget, remoteTarget, directory, families } = binding;
	const target = contentTarget ?? remoteTarget;
	if (!target || !families || !binding.desktopText) throw new Error("Invalid page scope");
	if (provision)
		for (const id of families)
			if (await isDurableFamilyReserved(directory, id)) throw new Error("Cannot replace plugin receipts");
	const digest = operationDigest(contentTarget ? contentSummary : {});
	const authorize = (key: OperationIdentity) => key.target === target && key.digest === digest;
	const approvals = createDurableApprovalGate((scope, item) => scope.revision === item.revision && authorize(item));
	return {
		approvals,
		attach(epoch: number, control: DurablePeer, session: DurableProcessScope): HostConnection {
			const ops = createDurablePageOperationHost(control, {
				...session,
				directory,
				epoch,
				provision,
				currentEpoch: () => (control.signal.aborted ? -1 : epoch),
				authorize,
				approve: (key, _input, signal) => approvals.request(control, session, key, signal),
			});
			provision = false;
			return {
				handlers: {
					"operation.start": ({ input, ...key }) => ops.start(key, input),
					"operation.get": (key, ctx) => ops.get(key, ctx.signal),
					"operation.cancel": (key, ctx) => ops.cancel(key, ctx.signal),
				},
				close: () => ops.close(),
			};
		},
	};
}
