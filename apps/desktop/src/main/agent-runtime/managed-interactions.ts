import { randomUUID } from "node:crypto";
import type { DurableContext, DurableHandlers, DurableParams, DurableReply } from "@pi-square/runtime-node/durable";
import { getDesktopPlanReviewBroker } from "../conversations/plan-review-broker.js";
import { getDesktopUserQuestionBroker } from "../conversations/user-question-broker.js";

type Turn = DurableParams<"tools.bind">;
type Kind = "question" | "plan" | "child";

export function managedInteractions(options: {
	verify(): void;
	lease(family: string, revision: string, kind: Kind): AbortSignal | undefined;
	current(family: string, connection: AbortSignal, turn: Turn): Promise<boolean>;
	confirmChild?(request: DurableParams<"child.confirm">, signal: AbortSignal): Promise<boolean>;
}): DurableHandlers {
	const pending = new WeakMap<AbortSignal, { key: string; cancel: AbortController }>();
	function dismiss(key: string, { connection }: DurableContext) {
		const item = connection && pending.get(connection);
		if (item?.key !== key || item.cancel.signal.aborted) return { accepted: false };
		item.cancel.abort();
		return { accepted: true };
	}
	async function present<T>(
		kind: Kind,
		id: string,
		turn: Turn,
		ctx: DurableContext,
		declined: T,
		show: (signal: AbortSignal) => Promise<T>,
	): Promise<T> {
		const { family, connection } = ctx;
		const lease = options.lease(family, turn.revision, kind);
		if (!connection || !lease || pending.has(connection)) return declined;
		const cancel = new AbortController();
		const signal = AbortSignal.any([connection, ctx.signal, cancel.signal, lease]);
		const current = async () =>
			!signal.aborted && (await options.current(family, connection, turn)) && !signal.aborted;
		pending.set(connection, { key: `${kind}:${id}`, cancel });
		try {
			options.verify();
			if (!(await current())) return declined;
			const result = await show(signal);
			if (!(await current())) return declined;
			options.verify();
			return result;
		} finally {
			cancel.abort();
			pending.delete(connection);
		}
	}
	// 面板身份由 Main 生成，不能由模型指定，也不复用文件许可的特殊请求前缀。
	const handlers: DurableHandlers = {
		"question.dismiss": ({ questionId }, ctx) => dismiss(`question:${questionId}`, ctx),
		"question.present": (ref, ctx) =>
			present<DurableReply<"question.present">>(
				"question",
				ref.questionId,
				ref,
				ctx,
				{ cancelled: true, answers: [] },
				async (signal) => {
					const result = await getDesktopUserQuestionBroker().handle(
						{ sessionId: ctx.family, requestId: randomUUID(), questions: ref.questions },
						signal,
					);
					return {
						cancelled: result.cancelled,
						answers: result.cancelled
							? []
							: result.answers.map(({ question, answers }) => ({ question, answers: [...answers] })),
					};
				},
			),
		"plan.dismiss": ({ reviewId }, ctx) => dismiss(`plan:${reviewId}`, ctx),
		"plan.review": (ref, ctx) =>
			present<DurableReply<"plan.review">>("plan", ref.reviewId, ref, ctx, { decision: "cancelled" }, (signal) =>
				getDesktopPlanReviewBroker().handle(
					{ sessionId: ctx.family, requestId: randomUUID(), plan: ref.plan },
					signal,
				),
			),
	};
	const confirm = options.confirmChild;
	if (confirm) {
		handlers["child.dismiss"] = ({ taskId }, ctx) => dismiss(`child:${taskId}`, ctx);
		handlers["child.confirm"] = async (ref, ctx) => ({
			accepted: await present("child", ref.taskId, ref, ctx, false, (signal) => confirm(ref, signal)),
		});
	}
	return handlers;
}
