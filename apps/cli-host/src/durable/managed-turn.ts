import { isDeepStrictEqual } from "node:util";
import type { DurableHandlers, DurableParams, DurablePeer, OperationIdentity } from "@pi-square/runtime-node/durable";

import type { SubmitPort } from "./managed-submit-hook.js";

/** 每个挂接槽独立持有单轮租约。领取中也不能降级成普通交互调用。 */
export function managedTurn(control: DurablePeer, revision: string, hook?: SubmitPort) {
	let active: DurableParams<"turn.claim"> | undefined;
	let ready = false;
	const handlers: DurableHandlers = {
		...hook?.handlers,
		async "turn.resource"(ref, context) {
			if (active || ref.revision !== revision) throw new Error("Unexpected turn resource");
			const material = await control.request("turn.resolve", ref, { deadline: context.deadline });
			if (active || control.signal.aborted) throw new Error("Turn resource retired");
			if (material.submit && !hook) throw new Error("Missing submit Hook");
			hook?.bind(ref, material.submit);
			return material;
		},
		async "turn.claim"(claim) {
			if (active || hook?.running() || claim.revision !== revision || !/^pi:turn:[1-9]\d*$/.test(claim.turnId))
				return { accepted: false };
			hook?.clear();
			active = claim;
			try {
				const { accepted } = await control.request("turn.verify", { ...claim, phase: "claim" });
				ready = accepted && !control.signal.aborted;
				return { accepted: ready };
			} finally {
				if (!ready) active = undefined;
			}
		},
		"turn.release"(claim) {
			if (!ready || !isDeepStrictEqual(active, claim)) return { accepted: false };
			active = undefined;
			ready = false;
			return { accepted: true };
		},
	};
	return {
		handlers,
		async verifyModel() {
			const original = active;
			if (!original) return;
			if (
				!ready ||
				!(await control.request("turn.verify", { ...original, phase: "model" })).accepted ||
				original !== active
			)
				throw new Error("Model dispatch revoked");
		},
		// 捕获原引用，不能在异步操作中改用后继轮次的权限。
		capture() {
			const original = active;
			if (!original) return undefined;
			return async (operation: OperationIdentity) =>
				ready &&
				original === active &&
				(await control.request("turn.verify", { ...original, phase: "operation", operation })).accepted &&
				original === active &&
				!control.signal.aborted;
		},
	};
}
