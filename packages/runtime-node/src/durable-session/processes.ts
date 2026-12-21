import type { RuntimeHostSessionBackend } from "@tengen/runtime-core";
import {
	createDurablePeer,
	type DurableApproval,
	type DurableHandlers,
	type DurableParams,
	type DurablePeerOptions,
	type DurableReply,
	type DurableTransport,
} from "../durable-protocol/index.js";
import { createDurableSupervisor, type DurableChildEntry, guardDurableParent } from "../durable-supervisor/index.js";
import { channel } from "./channel.js";
import { remotePorts } from "./control.js";
import type { Peer, Scope } from "./wire.js";
import { workerPorts } from "./worker.js";

function identity(scope: Scope, epoch: number) {
	return {
		family: scope.family,
		subject: JSON.stringify([scope.subject, scope.revision, scope.cwd, scope.agentId]),
		epoch,
	};
}
export function createDurableProcesses(options: {
	scope: Scope;
	host: DurableChildEntry;
	worker: DurableChildEntry;
	interactions?: DurableHandlers;
}) {
	const { scope } = options;
	let host: Peer | undefined;
	let capabilities: DurableTransport | undefined;
	let worker: Peer | undefined;
	let ports: ReturnType<typeof remotePorts> | undefined;
	const supervisor = createDurableSupervisor({
		host: options.host,
		worker: options.worker,
		async connect({ role, epoch, child, signal }) {
			const pipe = channel(child);
			const base = {
				...identity(scope, epoch),
				signal,
				role: "control" as const,
				peer: role,
				transport: pipe.control,
			};
			if (role === "host") {
				capabilities = pipe.capabilities;
				host = createDurablePeer({
					...base,
					handlers: options.interactions,
					required: ["worker.attach", "worker.retire"],
				});
				return host.connect();
			}
			const owner = host;
			const target = capabilities;
			if (!owner || !target) throw new Error("Host unavailable");
			const session = createDurablePeer({
				...base,
				required: ["open", "observe", "session.command", "session.view", "control"],
				onGap: () => binding.onGap(),
				onEvent: (e) => binding.onEvent(e),
			});
			const binding = remotePorts(
				scope,
				session,
				() => supervisor.current("worker")?.epoch === epoch && supervisor.current("host") !== undefined,
			);
			worker = session;
			ports = binding;
			const relay = (to: DurableTransport) => (frame: unknown) => {
				if (typeof frame !== "string") return session.close();
				try {
					to.send(frame);
				} catch {
					session.close();
				}
			};
			const down = target.listen(relay(pipe.capabilities), session.close);
			const up = pipe.capabilities.listen(relay(target), session.close);
			const retire = () => {
				down();
				up();
				if (!owner.signal.aborted) void owner.request("worker.retire", { epoch }).catch(() => owner.close());
			};
			signal.addEventListener("abort", retire, { once: true });
			if (!(await owner.request("worker.attach", { epoch })).accepted) throw new Error("Host attachment rejected");
			await session.connect();
		},
		async drain({ role }) {
			const peer = role === "host" ? host : worker;
			if (!peer || !(await peer.request("drain", {})).accepted || !(await peer.request("close", {})).accepted)
				throw new Error("Unconfirmed process drain");
		},
	});
	const backend: RuntimeHostSessionBackend = {
		createAssembly(request) {
			if (!ports || !supervisor.current("worker") || !supervisor.current("host"))
				throw new Error("Worker unavailable");
			return ports.backend.createAssembly(request);
		},
	};
	async function resolveApproval(item: DurableApproval, allowed: boolean, hostEpoch: number) {
		if (!host || supervisor.current("host")?.epoch !== hostEpoch || !supervisor.current("worker"))
			throw new Error("Retired approval");
		return host.request("approval.resolve", { ...item, allowed });
	}
	async function reconcile(workerEpoch: number, acknowledge?: DurableParams<"session.reconcile">["acknowledge"]) {
		if (!worker || !supervisor.current("host") || supervisor.current("worker")?.epoch !== workerEpoch)
			throw new Error("Retired Worker");
		const { receipt } = await worker.request("session.reconcile", acknowledge ? { acknowledge } : {});
		if (acknowledge && (receipt?.operationId !== acknowledge.operationId || receipt.status !== acknowledge.status))
			throw new Error("Unverified operation confirmation");
		return receipt ?? undefined;
	}
	return { ...supervisor, backend, resolveApproval, reconcile };
}

function childEpoch(role: string) {
	const epoch = Number(process.env.TENGEN_DURABLE_EPOCH);
	if (role !== process.env.TENGEN_DURABLE_ROLE || !Number.isSafeInteger(epoch) || epoch <= 0)
		throw new Error("Invalid child role");
	return epoch;
}

export interface HostConnection {
	handlers: DurableHandlers;
	close(): void;
}
export function serveDurableHost(
	scope: Scope,
	options: {
		attach(epoch: number, control: Peer, worker: () => Peer): HostConnection;
		interactions?: DurableHandlers;
		validateApproval?: DurablePeerOptions["validateApproval"];
		dispose(): Promise<void>;
	},
) {
	const epoch = childEpoch("host");
	const pipe = channel(process);
	let last = 0;
	let connection: HostConnection | undefined;
	let worker: Peer | undefined;
	let closing: Promise<void> | undefined;
	function retire() {
		const previous = worker;
		worker = undefined;
		previous?.close();
		connection?.close();
		connection = undefined;
	}
	function dispose() {
		retire();
		closing ??= options.dispose();
		return closing;
	}
	guardDurableParent(dispose);
	const control = createDurablePeer({
		...identity(scope, epoch),
		role: "host",
		peer: "control",
		transport: pipe.control,
		validateApproval: options.validateApproval,
		handlers: {
			...options.interactions,
			"worker.attach"({ epoch }) {
				if (epoch <= last || closing) return { accepted: false };
				retire();
				last = epoch;
				let bound: Peer;
				connection = options.attach(epoch, control, () => bound);
				bound = createDurablePeer({
					...identity(scope, epoch),
					role: "host",
					peer: "worker",
					transport: pipe.capabilities,
					handlers: connection.handlers,
				});
				worker = bound;
				bound.signal.addEventListener(
					"abort",
					() => {
						if (worker === bound) retire();
					},
					{ once: true },
				);
				return { accepted: true };
			},
			"worker.retire"({ epoch }) {
				if (epoch === last) retire();
				return { accepted: epoch === last };
			},
			async close() {
				await dispose();
				return { accepted: true };
			},
		},
	});
}

type Accounting = {
	reconcile(
		acknowledge?: DurableParams<"session.reconcile">["acknowledge"],
	): Promise<DurableReply<"session.reconcile">["receipt"] | undefined>;
};
export function serveDurableWorker(
	scope: Scope,
	options: {
		createBackend(host: Peer, attachControl: (port: Accounting) => void): RuntimeHostSessionBackend;
		handlers?: DurableHandlers;
	},
) {
	const epoch = childEpoch("worker");
	const pipe = channel(process);
	const base = { ...identity(scope, epoch), role: "worker" as const };
	const host = createDurablePeer({ ...base, peer: "host", transport: pipe.capabilities, handlers: options.handlers });
	let accounting: Accounting | undefined;
	let backend: RuntimeHostSessionBackend | undefined;
	let control: Peer;
	const ports = workerPorts(
		scope,
		{
			async createAssembly(request) {
				await host.connect();
				backend = options.createBackend(host, (port) => {
					accounting = port;
				});
				return backend.createAssembly(request);
			},
			async dispose() {
				accounting = undefined;
				await backend?.dispose?.();
			},
		},
		(event) => control.publish(event),
	);
	guardDurableParent(ports.release);
	control = createDurablePeer({
		...base,
		peer: "control",
		transport: pipe.control,
		handlers: {
			...ports.handlers,
			async "session.reconcile"({ acknowledge }) {
				if (!accounting) throw new Error("Operation accounting unavailable");
				return { receipt: (await accounting.reconcile(acknowledge)) ?? null };
			},
		},
	});
	host.signal.addEventListener("abort", control.close, { once: true });
}
