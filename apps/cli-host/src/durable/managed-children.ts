import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { type Context, createAssistantMessage, type SimpleStreamOptions, type StreamFunction } from "@pi-square/ai";
import type { DurableHandlers, DurableParams, DurablePeer, hostModelHandlers } from "@pi-square/runtime-node/durable";
import { manualTeamTool } from "@pi-square/runtime-pi-durable";

export const childInstructions = {
	reviewer:
		"Review only the supplied task. Return a concise text answer. You have no tools or access to the parent conversation.",
	analyst:
		"Analyze only the supplied task. Identify evidence, uncertainties and trade-offs in concise text. You have no tools or access to the parent conversation.",
	planner:
		"Plan only the supplied task. Return concise actionable steps without executing them. You have no tools or access to the parent conversation.",
} as const;
type ChildRequest = DurableParams<"child.authorize">;
type ChildStream = NonNullable<Parameters<typeof hostModelHandlers>[1]["childStream"]>;

// 子代理是独立签发的平台工具，不属于逐轮插件或 MCP 的按需目录。
export function assertChildTool(context: Context, authorized: boolean) {
	const tool = context.tools?.find((tool) => tool.name === manualTeamTool.name);
	if (!tool) return;
	if (
		!authorized ||
		context.tools?.some((tool) => tool.name === "exit_plan_mode") ||
		tool.description !== manualTeamTool.description ||
		!isDeepStrictEqual(structuredClone(tool.parameters), structuredClone(manualTeamTool.inputSchema))
	)
		throw new Error("Invalid child tool declaration");
}

// 历史只按批准的纯文本重建，不把 Worker 的工具、签名、统计或路由元数据交给服务。
function approvedMessages(request: ChildRequest, context: Context, model: Parameters<StreamFunction>[0]) {
	const prior = request.prior ?? [];
	if (context.messages.length !== 2 * prior.length + 1) throw new Error("Invalid child context");
	return context.messages.map((item, index) => {
		const pair = prior[Math.floor(index / 2)];
		const question = index % 2 === 0;
		const expected = question ? (pair?.prompt ?? request.prompt) : pair.answer;
		const content = item.content;
		if (
			item.role !== (question ? "user" : "assistant") ||
			(typeof content === "string"
				? content
				: content
						.map((part) => {
							if (part.type !== "text") throw new Error("Invalid child context");
							return part.text;
						})
						.join("")) !== expected
		)
			throw new Error("Invalid child context");
		if (question) return { role: "user" as const, content: expected, timestamp: Date.now() };
		const reply = createAssistantMessage({ api: model.api, provider: model.provider, model: model.id });
		reply.content.push({ type: "text", text: expected });
		return reply;
	});
}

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
				(request.prior &&
					(Buffer.byteLength(JSON.stringify(request.prior)) > 24576 ||
						request.prior.some(({ prompt, answer }) => !prompt.trim() || !answer.trim()))) ||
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
		const instructions = childInstructions[request.role];
		issued = undefined;
		if (
			control.signal.aborted ||
			!options.signal ||
			options.signal.aborted ||
			Date.now() > expires ||
			model.reasoning ||
			request.modelKey !== `${model.provider}/${model.id}` ||
			options.maxTokens !== request.maxTokens ||
			options.reasoning !== undefined ||
			context.tools?.length ||
			context.systemPrompt !== `<instructions>\n${instructions}\n</instructions>`
		)
			throw new Error("Invalid child context");
		const messages = approvedMessages(request, context, model);
		active = options.signal;
		return dispatch(
			model,
			{
				systemPrompt: instructions,
				messages,
			},
			{ ...options, sessionId: undefined, cacheRetention: "none" },
		);
	};
	return { handlers, childStream };
}
