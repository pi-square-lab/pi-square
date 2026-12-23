import { randomUUID } from "node:crypto";
import type { CodingAgentSandboxAuthorizationFunctionRequest } from "@tengen/coding-agent/function-extensions";
import type {
	DurableApproval,
	DurableContext,
	DurableHandlers,
	DurableProcessScope,
} from "@tengen/runtime-node/durable";
import { getDesktopSandboxAuthorizationBroker } from "../conversations/sandbox-authorization-broker.js";

export interface DesktopApprovalBinding {
	/** 原能力租约提前结束时撤下审批，并向仍存活的 Host 回送拒绝。 */
	readonly signal?: AbortSignal;
	resolveScope(family: string): DurableProcessScope | undefined;
	/** 由受信宿主按原操作、摘要、目标、主体和修订解析，不从模型参数推断能力。 */
	describe(
		item: Readonly<DurableApproval>,
		context: DurableContext,
	): Omit<CodingAgentSandboxAuthorizationFunctionRequest, "requestId" | "sessionId" | "sensitive"> | undefined;
	resolveApproval(
		item: DurableApproval,
		allowed: boolean,
		epoch: number,
		family: string,
	): Promise<{ accepted: boolean }>;
	onUnavailable(): void;
}

function key(item: DurableApproval, context: DurableContext) {
	return JSON.stringify([
		context.epoch,
		context.family,
		context.subject,
		item.approvalId,
		item.operationId,
		item.taskId,
		item.callId,
		item.target,
		item.digest,
		item.revision,
		item.deadline,
	]);
}

export function desktopDurableApprovals(binding: DesktopApprovalBinding) {
	const broker = getDesktopSandboxAuthorizationBroker();
	const pending = new Map<string, AbortController>();
	let closed = false;
	const handlers: DurableHandlers = {
		"approval.request"(item, context) {
			const page = broker.pageSignal;
			const id = key(item, context);
			const delay = item.deadline - Date.now();
			if (closed || !page || context.signal.aborted || delay <= 0 || delay > 2147483647 || pending.has(id))
				return { accepted: false };
			const scope = binding.resolveScope(context.family);
			if (!scope || scope.revision !== item.revision) return { accepted: false };
			// 原绑定必须按值保留，不能在弹窗回执时仅按名称重新解析或复用可变对象。
			const { family, subject, agentId, cwd, revision } = scope;
			const original = Object.freeze({ ...item });
			const description = binding.describe(original, context);
			if (!description) return { accepted: false };
			const request = { ...description, requestId: randomUUID(), sessionId: context.family, sensitive: true };
			const controller = new AbortController();
			pending.set(id, controller);
			const lifetime = AbortSignal.any([context.signal, controller.signal]);
			const signal = AbortSignal.any(binding.signal ? [lifetime, page, binding.signal] : [lifetime, page]);
			let responding = false;
			const timer = setTimeout(() => controller.abort(), delay);
			timer.unref();
			function remove() {
				clearTimeout(timer);
				signal.removeEventListener("abort", retired);
				if (pending.get(id) === controller) pending.delete(id);
			}
			function respond(allowed: boolean) {
				if (responding) return;
				responding = true;
				remove();
				if (closed || lifetime.aborted || Date.now() >= original.deadline) return;
				if (allowed) {
					try {
						const current = binding.resolveScope(family);
						allowed =
							!!current &&
							current.subject === subject &&
							current.agentId === agentId &&
							current.cwd === cwd &&
							current.revision === revision &&
							current.family === family;
					} catch {
						// 即使权限源不可用，也必须向原 Host 发出拒绝而非等待超时。
						allowed = false;
					}
				}
				void binding.resolveApproval(original, allowed && !signal.aborted, context.epoch, context.family).then(
					(reply) => {
						if (!reply.accepted) binding.onUnavailable();
					},
					() => binding.onUnavailable(),
				);
			}
			function retired() {
				respond(false);
			}
			// Host 先接收 accepted，才允许同一身份的 resolve 进入其一次性核验表。
			setImmediate(() => {
				if (signal.aborted || Date.now() >= original.deadline) return respond(false);
				signal.addEventListener("abort", retired, { once: true });
				void broker.handle(request, signal).then(
					(decision) => respond(decision === "allow_once"),
					() => respond(false),
				);
			});
			return { accepted: true };
		},
		"approval.retire"(item, context) {
			const controller = pending.get(key(item, context));
			controller?.abort();
			return { accepted: !!controller };
		},
	};
	return {
		handlers,
		dispose() {
			closed = true;
			for (const item of pending.values()) item.abort();
			pending.clear();
		},
	};
}
