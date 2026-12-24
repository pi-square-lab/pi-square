import { randomUUID } from "node:crypto";
import type { SimpleStreamOptions, StreamFunction } from "@tengen/ai";
import type { DurableHandlers, DurableParams, DurablePeer, hostModelHandlers } from "@tengen/runtime-node/durable";

export const reviewerInstructions =
	"Review only the supplied task. Return a concise text answer. You have no tools or access to the parent conversation.";
type ChildRequest = DurableParams<"child.authorize">;
type ChildStream = NonNullable<Parameters<typeof hostModelHandlers>[1]["childStream"]>;

// 一次请求只绑定本次挂接下的一个父 ToolTask，不将许可或审批材料放进子历史。
export function managedChildren(control: DurablePeer, revision: string, dispatch: StreamFunction) {
	let pending: ChildRequest | undefined;
	let issued: { request: ChildRequest; ticket: string; expires: number } | undefined;
	let active: AbortSignal | undefined;
	const handlers: DurableHandlers = {
		async "child.authorize"(request, ctx) {
			if (
				pending ||
				(active && !active.aborted) ||
				request.revision !== revision ||
				!request.prompt.trim() ||
				!request.summary.trim() ||
				!/^\d+$/.test(request.taskId)
			)
				return {};
			issued = undefined;
			pending = request;
			try {
				const reply = await control.request("child.confirm", request, { deadline: ctx.deadline });
				if (!reply.accepted || pending !== request || ctx.signal.aborted || control.signal.aborted) return {};
				const ticket = randomUUID();
				issued = { request, ticket, expires: Date.now() + 30000 };
				return { ticket };
			} finally {
				if (pending === request) pending = undefined;
			}
		},
		async "child.cancel"({ taskId }) {
			if (issued?.request.taskId === taskId) issued = undefined;
			if (pending?.taskId !== taskId) return { accepted: false };
			pending = undefined;
			return control.request("child.dismiss", { taskId });
		},
	};
	const childStream: ChildStream = (ticket, model, context, options: SimpleStreamOptions) => {
		if (!issued || issued.ticket !== ticket) throw new Error("Missing child permission");
		const { request, expires } = issued;
		issued = undefined;
		const message = context.messages[0];
		const content = message?.content;
		const prompt =
			typeof content === "string"
				? content
				: content?.length === 1 && content[0].type === "text"
					? content[0].text
					: undefined;
		if (
			control.signal.aborted ||
			!options.signal ||
			options.signal.aborted ||
			Date.now() > expires ||
			model.reasoning ||
			request.modelKey !== `${model.provider}/${model.id}` ||
			options.maxTokens !== request.maxTokens ||
			options.reasoning !== undefined ||
			context.messages.length !== 1 ||
			message?.role !== "user" ||
			prompt !== request.prompt ||
			context.tools?.length ||
			context.systemPrompt !== `<instructions>\n${reviewerInstructions}\n</instructions>`
		)
			throw new Error("Invalid child context");
		active = options.signal;
		return dispatch(
			model,
			{
				systemPrompt: reviewerInstructions,
				messages: [{ role: "user", content: request.prompt, timestamp: Date.now() }],
			},
			{ ...options, sessionId: undefined, cacheRetention: "none" },
		);
	};
	return { handlers, childStream };
}
