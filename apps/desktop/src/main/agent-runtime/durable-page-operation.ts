import type {
	DurableContext,
	DurableHandlers,
	DurableProcessScope,
	DurableReply,
	OperationIdentity,
} from "@pi-square/runtime-node/durable";
import { getDesktopSandboxAuthorizationBroker } from "../conversations/sandbox-authorization-broker.js";
import { type DesktopApprovalBinding, desktopDurableApprovals } from "./durable-approvals.js";

type Receipt = DurableReply<"operation.inspect">;
export type PageAuthority = Pick<DesktopApprovalBinding, "resolveApproval" | "resolveScope"> & {
	signal: AbortSignal;
	verify(): void;
};

/** 每族仅支持串行页面作业。后继调用不能继承原页面的授权。 */
export function managedPageHandlers(
	binding: PageAuthority,
	target: string,
	digest: string,
	capture: (scope: DurableProcessScope) => ReturnType<typeof bindDurablePageOperation> | undefined,
): DurableHandlers {
	const pages = new Map<string, ReturnType<typeof bindDurablePageOperation>>();
	binding.signal.addEventListener(
		"abort",
		() => {
			for (const page of pages.values()) page.dispose();
			pages.clear();
		},
		{ once: true },
	);
	return {
		"approval.request"(item, ctx) {
			const scope = binding.resolveScope(ctx.family);
			if (
				!scope ||
				scope.revision !== item.revision ||
				item.target !== target ||
				item.digest !== digest ||
				item.preview !== undefined ||
				binding.signal.aborted
			)
				return { accepted: false };
			const page = capture(scope);
			if (!page) return { accepted: false };
			pages.get(ctx.family)?.dispose();
			pages.set(ctx.family, page);
			return page.handlers["approval.request"]!(item, ctx);
		},
		"approval.retire": (item, ctx) =>
			pages.get(ctx.family)?.handlers["approval.retire"]?.(item, ctx) ?? { accepted: false },
		"operation.present": (key, ctx) =>
			pages.get(ctx.family)?.handlers["operation.present"]?.(key, ctx) ?? {
				operationId: key.operationId,
				status: "unknown",
			},
		"operation.inspect": (key, ctx) =>
			pages.get(ctx.family)?.handlers["operation.inspect"]?.(key, ctx) ?? {
				operationId: key.operationId,
				status: "unknown",
			},
	};
}

function same(a: OperationIdentity, b: OperationIdentity) {
	return (
		a.operationId === b.operationId &&
		a.callId === b.callId &&
		a.taskId === b.taskId &&
		a.target === b.target &&
		a.digest === b.digest
	);
}

/** 一个受信 Turn 的单项作业。输入、handler 和工具权限由原装配固定，不从 IPC 反序列化。 */
export function bindDurablePageOperation(
	binding: DesktopApprovalBinding & {
		scope: DurableProcessScope;
		/** 检查原激活、Turn 租约与操作目标。普通快照更新不能把旧作业转给新 handler。 */
		authorized(key: Readonly<OperationIdentity>): boolean;
		invoke(
			key: Readonly<OperationIdentity>,
			signal: AbortSignal,
		): Promise<{ status: "succeeded"; output: string } | { status: "failed" }>;
		signal: AbortSignal;
	},
) {
	const scope = { ...binding.scope };
	const broker = getDesktopSandboxAuthorizationBroker();
	const disposed = new AbortController();
	let original:
		| {
				key: OperationIdentity;
				approvalId: string;
				connection: AbortSignal;
				epoch: number;
				page: AbortSignal;
				deadline: number;
				grant?: Promise<boolean>;
		  }
		| undefined;
	let receipt: Receipt | undefined;
	function current(key: OperationIdentity, ctx: DurableContext) {
		if (
			disposed.signal.aborted ||
			binding.signal.aborted ||
			ctx.signal.aborted ||
			ctx.family !== scope.family ||
			!ctx.connection ||
			ctx.connection.aborted
		)
			return false;
		const active = binding.resolveScope(scope.family);
		return (
			!!active &&
			active.family === scope.family &&
			active.revision === scope.revision &&
			active.cwd === scope.cwd &&
			active.agentId === scope.agentId &&
			active.subject === scope.subject &&
			binding.authorized(key)
		);
	}
	const approvals = desktopDurableApprovals({
		...binding,
		describe(item, ctx) {
			const page = broker.pageSignal;
			if (original || !page || !ctx.connection || !current(item, ctx)) return;
			const description = binding.describe(item, ctx);
			if (description)
				original = {
					key: item,
					approvalId: item.approvalId,
					connection: ctx.connection,
					epoch: ctx.epoch,
					page,
					deadline: item.deadline,
				};
			return description;
		},
		async resolveApproval(item, allowed, epoch, family) {
			const slot = original;
			if (
				!slot ||
				slot.approvalId !== item.approvalId ||
				slot.epoch !== epoch ||
				family !== scope.family ||
				!same(slot.key, item)
			)
				return { accepted: false };
			const approve =
				allowed &&
				!slot.page.aborted &&
				!slot.connection.aborted &&
				!disposed.signal.aborted &&
				!binding.signal.aborted;
			const reply = binding.resolveApproval(item, approve, epoch, family);
			// 原 Host 可能先请求启动再回送确认。拒绝或丢失确认均不启动。
			if (approve)
				slot.grant = reply.then(
					(result) => result.accepted,
					() => false,
				);
			return reply;
		},
	});
	function inspect(key: OperationIdentity, ctx: DurableContext): Receipt {
		if (
			!original ||
			original.epoch !== ctx.epoch ||
			original.page.aborted ||
			!same(original.key, key) ||
			!current(key, ctx) ||
			!receipt
		)
			return { operationId: key.operationId, status: "unknown" };
		return { ...receipt };
	}
	const handlers: DurableHandlers = {
		...approvals.handlers,
		"operation.inspect": inspect,
		async "operation.present"(key, ctx): Promise<Receipt> {
			const slot = original;
			const { operationId } = key;
			if (
				!slot ||
				!slot.grant ||
				slot.connection !== ctx.connection ||
				slot.epoch !== ctx.epoch ||
				slot.page.aborted ||
				slot.deadline <= Date.now() ||
				!same(slot.key, key) ||
				!current(key, ctx)
			)
				return { operationId, status: "unknown" };
			// 只有一个请求可等待本次确认。审批期间失去的租约不得因回执到达而复活。
			const grant = slot.grant;
			slot.grant = undefined;
			if (!(await grant) || slot.page.aborted || slot.deadline <= Date.now() || !current(key, ctx))
				return { operationId, status: "unknown" };
			// Worker 退休只撤销连接，不取消已经交给原页面的作业。
			const signal = AbortSignal.any([slot.page, binding.signal, disposed.signal]);
			receipt = { operationId, status: "running" };
			async function run() {
				try {
					const result = await binding.invoke(Object.freeze(key), signal);
					if (!signal.aborted && result.status === "failed") {
						receipt = { operationId, status: "failed" };
						return;
					}
					if (
						!signal.aborted &&
						result.status === "succeeded" &&
						typeof result.output === "string" &&
						Buffer.byteLength(result.output) <= 16384
					) {
						receipt = { operationId, status: "succeeded", output: result.output };
						return;
					}
				} catch {
					// handler 返回失败不证明外部作业未执行，不传递原始异常或自动补发。
				}
				receipt = { operationId, status: "unknown" };
			}
			void run();
			return { operationId, status: "running" };
		},
	};
	return {
		handlers,
		dispose() {
			disposed.abort();
			approvals.dispose();
			receipt = undefined;
			original = undefined;
		},
	};
}
