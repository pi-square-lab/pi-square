import { setTimeout as delay } from "node:timers/promises";
import {
	createOperationHost,
	type OperationHostOptions,
	type OperationIdentity,
	type OperationResult,
} from "../durable-operations/index.js";
import { waitForReply } from "../durable-protocol/peer.js";
import type { Peer } from "./wire.js";

/** 仅适用于受信控制端预绑定的单项作业。真实操作和审批归原 Host，控制端只持有页面句柄。 */
export function createDurablePageOperationHost(
	control: Peer,
	options: Omit<OperationHostOptions, "execute" | "lookup" | "cancelExternal" | "approve"> & {
		approve: NonNullable<OperationHostOptions["approve"]>;
	},
) {
	const closed = new AbortController();
	const lifetime = AbortSignal.any([control.signal, closed.signal, ...(options.signal ? [options.signal] : [])]);
	const { authorize, currentEpoch, epoch } = options;
	if (typeof options.approve !== "function") throw new Error("Page operation approval required");
	const ops = createOperationHost({
		...options,
		cancelExternal: undefined,
		async execute(key, _input, signal) {
			signal.throwIfAborted();
			return control.request("operation.present", key);
		},
		lookup: (key) => control.request("operation.inspect", key),
	});
	// SQLite 可以证明效果已发生，但不能证明原页面、插件及 Turn 仍有交付权。
	// start 重提、查询和取消竞态都可能读取同一条持久终态，任何一条出口都不能绕过复核。
	async function deliver(
		key: OperationIdentity,
		result: OperationResult,
		signal?: AbortSignal,
	): Promise<OperationResult> {
		if (result.status !== "succeeded") return result;
		const alive = signal ? AbortSignal.any([lifetime, signal]) : lifetime;
		const current = alive.aborted ? undefined : await waitForReply(control.request("operation.inspect", key), alive);
		if (
			current?.status !== "succeeded" ||
			current.output !== result.output ||
			alive.aborted ||
			currentEpoch() !== epoch ||
			authorize(key, "get") !== true
		)
			return { operationId: key.operationId, status: "unknown" };
		return result;
	}
	return {
		async start(key: OperationIdentity, input: unknown) {
			return deliver(key, await ops.start(key, input));
		},
		async get(key: OperationIdentity, signal?: AbortSignal) {
			return deliver(key, await ops.get(key, signal), signal);
		},
		async cancel(key: OperationIdentity, signal?: AbortSignal) {
			return deliver(key, await ops.cancel(key, signal), signal);
		},
		close() {
			closed.abort();
			ops.close();
		},
	};
}

/** 页面没有独立推送口。只查询原键，退避可中止；唤醒后仍由 Pi 核验收据。 */
export async function waitForDurablePageOperation(host: Peer, key: OperationIdentity, signal: AbortSignal) {
	let backoff = 25;
	while (!signal.aborted) {
		const result = await waitForReply(host.request("operation.get", key), signal);
		if (result?.status !== "running" || signal.aborted) return;
		await delay(backoff, undefined, { signal });
		backoff = Math.min(1000, backoff * 2);
	}
}
