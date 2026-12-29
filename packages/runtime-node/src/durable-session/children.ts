import type { RuntimeHostSessionBackend } from "@pi-square/runtime-core";
import {
	createDurablePeer,
	type DurableHandlers,
	type DurableParams,
	type DurablePeerOptions,
	type DurableReply,
} from "../durable-protocol/index.js";
import { guardDurableParent } from "../durable-supervisor/index.js";
import { channel } from "./channel.js";
import type { ResolveExtensions } from "./extensions.js";
import type { Peer, Scope } from "./wire.js";
import { workerPorts } from "./worker.js";

export const maxFamilies = 32;
export type ResolveScope = (family: string) => Scope | undefined;
// 每一端从自己的可信装配取身份；请求只能选择已授权族，不能指定工作区或凭证。
export function resolveFamily(root: Scope, family: string, resolve?: ResolveScope) {
	const scope = resolve ? resolve(family) : root;
	if (
		!scope ||
		scope.family !== family ||
		!family.trim() ||
		scope.subject !== root.subject ||
		scope.cwd !== root.cwd ||
		!scope.agentId ||
		!scope.revision
	)
		throw new Error("Untrusted session binding");
	return { ...scope };
}
export function identity(scope: Scope, epoch: number, lease = 0) {
	return {
		family: scope.family,
		subject: JSON.stringify([scope.subject, scope.revision, scope.cwd, scope.agentId, lease]),
		epoch,
	};
}

type Pipes = ReturnType<ReturnType<typeof channel>["session"]>;
function serve(
	role: "host" | "worker",
	root: Scope,
	resolve: ResolveScope | undefined,
	bind: (scope: Scope, epoch: number, childEpoch: number, lease: number, pipes: Pipes) => () => Promise<void>,
	dispose?: () => Promise<void>,
) {
	const childEpoch = Number(process.env.PI_SQUARE_DURABLE_EPOCH);
	if (role !== process.env.PI_SQUARE_DURABLE_ROLE || !Number.isSafeInteger(childEpoch) || childEpoch <= 0)
		throw new Error("Invalid child role");
	const pipe = channel(process);
	const sessions = new Map<number, { family: string; epoch: number; release(): Promise<void> }>();
	let high = 0;
	let closing: Promise<void> | undefined;
	async function retire(lease: number, epoch: number) {
		const slot = sessions.get(lease);
		if (!slot) return { accepted: true };
		if (slot.epoch !== epoch) return { accepted: false };
		await slot.release();
		sessions.delete(lease);
		return { accepted: true };
	}
	function close() {
		closing ??= (async () => {
			const all = await Promise.allSettled([...sessions].map(([lease, slot]) => retire(lease, slot.epoch)));
			await dispose?.();
			if (all.some((r) => r.status === "rejected")) throw new Error("Unconfirmed family teardown");
		})();
		return closing;
	}
	guardDurableParent(close);
	createDurablePeer({
		...identity(root, childEpoch),
		role,
		peer: "control",
		transport: pipe.control,
		handlers: {
			"worker.attach"({ epoch, lease, family }) {
				if (
					closing ||
					lease <= high ||
					sessions.size >= maxFamilies ||
					(role === "worker" && childEpoch !== epoch) ||
					[...sessions.values()].some((s) => s.family === family)
				)
					return { accepted: false };
				high = lease;
				const scope = resolveFamily(root, family, resolve);
				const release = bind(scope, epoch, childEpoch, lease, pipe.session(lease));
				let done: Promise<void> | undefined;
				sessions.set(lease, {
					family,
					epoch,
					release: () => {
						done ??= release().catch((error) => {
							done = undefined;
							throw error;
						});
						return done;
					},
				});
				return { accepted: true };
			},
			"worker.retire": ({ lease, epoch }) => retire(lease, epoch),
			async close() {
				await close();
				return { accepted: true };
			},
		},
	});
}
export interface HostConnection {
	handlers: DurableHandlers;
	close(): void | Promise<void>;
}
export function serveDurableHost(
	root: Scope,
	options: {
		resolveScope?: ResolveScope;
		attach(epoch: number, control: Peer, worker: () => Peer, scope: Scope): HostConnection;
		interactions?: DurableHandlers;
		validateApproval?: DurablePeerOptions["validateApproval"];
		dispose(): Promise<void>;
	},
) {
	serve(
		"host",
		root,
		options.resolveScope,
		(scope, epoch, hostEpoch, lease, pipe) => {
			const control = createDurablePeer({
				...identity(scope, hostEpoch, lease),
				role: "host",
				peer: "control",
				transport: pipe.control,
				validateApproval: options.validateApproval,
				handlers: options.interactions,
			});
			let worker: Peer;
			let connection: HostConnection | undefined;
			try {
				connection = options.attach(epoch, control, () => worker, scope);
				worker = createDurablePeer({
					...identity(scope, epoch, lease),
					role: "host",
					peer: "worker",
					transport: pipe.capabilities,
					handlers: connection.handlers,
				});
			} catch (error) {
				control.close();
				throw error;
			}
			control.signal.addEventListener("abort", worker.close, { once: true });
			worker.signal.addEventListener("abort", control.close, { once: true });
			return async () => {
				control.close();
				worker.close();
				await connection.close();
			};
		},
		() => options.dispose(),
	);
}

type Accounting = {
	reconcile(
		acknowledge?: DurableParams<"session.reconcile">["acknowledge"],
	): Promise<DurableReply<"session.reconcile">["receipt"] | undefined>;
};
export function serveDurableWorker(
	root: Scope,
	options: {
		resolveScope?: ResolveScope;
		sessionExtensions?: ResolveExtensions;
		/** 仅由受信入口授权；远端请求不能开启账本。 */
		ledger?: true;
		createBackend(host: Peer, attachControl: (port: Accounting) => void, scope: Scope): RuntimeHostSessionBackend;
		handlers?: DurableHandlers | ((scope: Scope) => DurableHandlers);
	},
) {
	const ledger = options.ledger === true ? true : undefined;
	serve("worker", root, options.resolveScope, (scope, epoch, _, lease, pipe) => {
		const extensions = options.sessionExtensions?.(Object.freeze(scope));
		const base = { ...identity(scope, epoch, lease), role: "worker" as const };
		const handlers = typeof options.handlers === "function" ? options.handlers(scope) : options.handlers;
		const host = createDurablePeer({ ...base, peer: "host", transport: pipe.capabilities, handlers });
		let accounting: Accounting | undefined;
		let backend: RuntimeHostSessionBackend | undefined;
		let control: Peer;
		const ports = workerPorts(
			scope,
			{
				async createAssembly(request) {
					await host.connect();
					backend = options.createBackend(
						host,
						(port) => {
							accounting = port;
						},
						scope,
					);
					return backend.createAssembly(request);
				},
				async dispose() {
					accounting = undefined;
					await backend?.dispose?.();
				},
			},
			(event) => control.signal.aborted || control.publish(event),
			extensions,
			ledger,
		);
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
		control.signal.addEventListener("abort", host.close, { once: true });
		return async () => {
			try {
				await ports.release();
			} finally {
				control.close();
				host.close();
			}
		};
	});
}
