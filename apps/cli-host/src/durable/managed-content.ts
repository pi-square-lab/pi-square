import {
	createDurableApprovalGate,
	createDurablePageOperationHost,
	type DurablePeer,
	type DurableProcessScope,
	type HostConnection,
	type OperationIdentity,
	operationDigest,
} from "@tengen/runtime-node/durable";
import { isDurableFamilyReserved } from "@tengen/runtime-pi-durable";
import { contentSummary, type textScope } from "./text-binding.js";

export async function managedContent(binding: ReturnType<typeof textScope>, provision: boolean) {
	const { contentTarget, directory, families } = binding;
	if (!contentTarget || !families || !binding.desktopText) throw new Error("Invalid content scope");
	if (provision)
		for (const id of families)
			if (await isDurableFamilyReserved(directory, id)) throw new Error("Cannot replace plugin receipts");
	const digest = operationDigest(contentSummary);
	const authorize = (key: OperationIdentity) => key.target === contentTarget && key.digest === digest;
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
