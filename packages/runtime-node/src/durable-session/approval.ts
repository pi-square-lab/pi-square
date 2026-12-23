import { randomUUID } from "node:crypto";
import type { OperationIdentity } from "../durable-operations/index.js";
import type { DurableApproval, DurableHandlers } from "../durable-protocol/index.js";
import type { Peer, Scope } from "./wire.js";

// 只持有在途裁决，不持久化授权。原键及参数匹配由同一 S4 Peer 在回调前验证。
export function createDurableApprovalGate(authorize: (scope: Scope, item: DurableApproval) => boolean) {
	const pending = new Map<string, { scope: Scope; signal: AbortSignal; finish(allowed: boolean): void }>();
	function validateApproval(item: DurableApproval) {
		const slot = pending.get(item.approvalId);
		if (!slot) return false;
		let allowed = false;
		try {
			allowed =
				!slot.signal.aborted && item.revision === slot.scope.revision && authorize(slot.scope, item) === true;
			return allowed;
		} finally {
			// Peer 已消费这次批准；拒绝或权限源抛错时不会再调用 resolve 处理器。
			if (!allowed) slot.finish(false);
		}
	}
	const interactions: DurableHandlers = {
		"approval.resolve"(item, ctx) {
			const slot = pending.get(item.approvalId);
			if (!slot || slot.signal.aborted || slot.scope.family !== ctx.family) return { accepted: false };
			slot.finish(item.allowed);
			return { accepted: true };
		},
	};
	async function request(control: Peer, scope: Scope, key: OperationIdentity, revoked: AbortSignal, preview?: string) {
		const deadline = Date.now() + 120000;
		const item = {
			...key,
			revision: scope.revision,
			approvalId: randomUUID(),
			deadline,
			...(preview === undefined ? {} : { preview }),
		};
		const signal = AbortSignal.any([control.signal, revoked, AbortSignal.timeout(120000)]);
		if (signal.aborted || pending.size >= 64 || !authorize(scope, item)) return false;
		let finish!: (allowed: boolean) => void;
		const decision = new Promise<boolean>((resolve) => {
			finish = resolve;
		});
		pending.set(item.approvalId, { scope, signal, finish });
		const cancel = () => finish(false);
		signal.addEventListener("abort", cancel, { once: true });
		try {
			const accepted = control.request("approval.request", item, { deadline }).then((reply) => reply.accepted);
			// 在审批 UI 确认收到前失联也要结束等待。迟到确认不能复活已撤销的授权。
			if (!(await Promise.race([accepted, decision.then(() => false)]))) return false;
			return (await decision) && !signal.aborted && Date.now() < deadline && authorize(scope, item);
		} finally {
			pending.delete(item.approvalId);
			signal.removeEventListener("abort", cancel);
			if (signal.aborted && !control.signal.aborted)
				void control.request("approval.retire", item).catch(() => control.close());
		}
	}
	return { interactions, validateApproval, request };
}
