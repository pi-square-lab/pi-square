import {
	CODING_AGENT_ASK_USER_QUESTION_FUNCTION,
	CODING_AGENT_PLAN_REVIEW_FUNCTION,
} from "@pi-square/coding-agent/function-extensions";
import type { InitializationRollbackScope } from "@pi-square/runtime-core";
import type { SessionExtensionFunctionRegistry } from "@pi-square/runtime-core/session-extensions";
import type { DurableHandlers, DurableParams, DurablePeer } from "@pi-square/runtime-node/durable";

// 审批与提问使用同一挂接的单个等待槽，取消按种类及 ID 关联，不能撤销其他轮次的面板。
export function interactionRelay(control: DurablePeer, revision: string): DurableHandlers {
	let pending: { key: string; cancelled: boolean } | undefined;
	async function relay<T>(key: string, version: string, signal: AbortSignal, send: () => Promise<T>, cancelled: T) {
		if (pending || version !== revision || signal.aborted) throw new Error("Invalid project interaction");
		const active = { key, cancelled: false };
		pending = active;
		try {
			const result = await send();
			return active.cancelled || signal.aborted || control.signal.aborted ? cancelled : result;
		} finally {
			pending = undefined;
		}
	}
	function dismiss(key: string, send: () => Promise<{ accepted: boolean }>) {
		if (pending?.key !== key || pending.cancelled) return { accepted: false };
		pending.cancelled = true;
		return send();
	}
	const handlers: DurableHandlers = {
		"plan.submit": (ref, ctx) =>
			relay(
				`plan:${ref.reviewId}`,
				ref.revision,
				ctx.signal,
				() => control.request("plan.review", ref, { deadline: ctx.deadline }),
				{ decision: "cancelled" } as const,
			),
		"plan.cancel": (ref) => dismiss(`plan:${ref.reviewId}`, () => control.request("plan.dismiss", ref)),
		"question.ask": (ref, ctx) =>
			relay(
				`question:${ref.questionId}`,
				ref.revision,
				ctx.signal,
				() => control.request("question.present", ref, { deadline: ctx.deadline }),
				{ cancelled: true, answers: [] },
			),
		"question.cancel": (ref) => dismiss(`question:${ref.questionId}`, () => control.request("question.dismiss", ref)),
	};
	return handlers;
}

export function bindProjectInteractions(
	registry: SessionExtensionFunctionRegistry,
	host: DurablePeer,
	resources: InitializationRollbackScope,
	sessionId: string,
	turn: DurableParams<"tools.bind">,
	plan?: { isPlanActive(): boolean },
) {
	async function wait<T>(
		session: string,
		signal: AbortSignal,
		submit: (deadline: number) => Promise<T>,
		revoke: () => Promise<unknown>,
	) {
		if (session !== sessionId) throw new Error("Project interaction session mismatch");
		signal.throwIfAborted();
		const cancel = () => {
			void revoke().catch(() => host.close());
		};
		signal.addEventListener("abort", cancel, { once: true });
		try {
			const result = await submit(Date.now() + 30 * 60_000);
			signal.throwIfAborted();
			host.signal.throwIfAborted();
			return result;
		} finally {
			signal.removeEventListener("abort", cancel);
		}
	}
	if (plan) {
		const rollback = registry.register(
			CODING_AGENT_PLAN_REVIEW_FUNCTION,
			async ({ requestId: reviewId, sessionId, plan: content }, signal) => {
				if (!plan.isPlanActive() || content.length > 200000) throw new Error("Invalid project plan");
				const result = await wait(
					sessionId,
					signal,
					(deadline) => host.request("plan.submit", { ...turn, reviewId, plan: content }, { deadline }),
					() => host.request("plan.cancel", { reviewId }),
				);
				return plan.isPlanActive() ? result : { decision: "cancelled" };
			},
		);
		resources.defer({ id: "plan-review", rollback });
	}
	const rollback = registry.register(
		CODING_AGENT_ASK_USER_QUESTION_FUNCTION,
		({ requestId: questionId, sessionId, questions }, signal) =>
			wait(
				sessionId,
				signal,
				(deadline) =>
					host.request(
						"question.ask",
						{
							...turn,
							questionId,
							questions: questions.map(({ header, question, multiSelect, options }) => ({
								header,
								question,
								multiSelect: multiSelect ?? false,
								options: options.map(({ label, description, badges }) => ({
									label,
									description,
									...(badges && { badges: [...badges] }),
								})),
							})),
						},
						{ deadline },
					),
				() => host.request("question.cancel", { questionId }),
			),
	);
	resources.defer({ id: "project-question", rollback });
}
