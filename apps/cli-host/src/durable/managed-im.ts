import {
	createDurableApprovalGate,
	createOperationHost,
	type DurablePeer,
	type DurableProcessScope,
	type HostConnection,
	type OperationIdentity,
	operationDigest,
} from "@pi-square/runtime-node/durable";
import { isDurableFamilyReserved } from "@pi-square/runtime-pi-durable";
import type { textScope } from "./text-binding.js";

export async function managedIm(binding: ReturnType<typeof textScope>, provision: boolean) {
	const { scope, directory, imTarget } = binding;
	if (!imTarget || (provision && (await isDurableFamilyReserved(directory, scope.family))))
		throw new Error("Invalid IM operation binding");
	const digest = operationDigest({});
	const authorize = (key: OperationIdentity) => key.target === imTarget && key.digest === digest;
	const approvals = createDurableApprovalGate(
		(session, item) => session.revision === item.revision && authorize(item),
	);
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
			const operations = createOperationHost({
				...session,
				directory,
				epoch,
				signal: control.signal,
				currentEpoch: () => (control.signal.aborted ? -1 : epoch),
				authorize,
				approve: (key, _input, signal) => approvals.request(control, session, key, signal),
				async execute(key, _input, signal) {
					signal.throwIfAborted();
					return control.request("operation.deliver", key, { deadline: Date.now() + 35000 });
				},
			});
			return {
				handlers: {
					"operation.start": ({ input, ...key }) => operations.start(key, input),
					"operation.get": (key, ctx) => operations.get(key, ctx.signal),
					"operation.cancel": (key) => operations.cancel(key),
				},
				close: () => operations.close(),
			};
		},
	};
}
