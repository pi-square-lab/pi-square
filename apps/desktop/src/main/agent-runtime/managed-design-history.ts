import type { RuntimeHost } from "@pi-square/runtime-core";
import { mainT } from "../i18n/index.js";
import { getAppLogger } from "../logger.js";
import { createDesktopPluginHookAdapterFactory } from "../plugins/coding-agent-hook-adapter.js";
import { isSystemPluginId, pluginAgentContributionService } from "../plugins/plugin-catalog.js";
import type { ConfirmOperation } from "./managed-tool-bridge.js";

const design = "pi-square-ui-design";
const log = getAppLogger("agent-runtime");

/** 挂接只持有通知租约；不从历史重放设计提交，也不把通知结果当作续跑请求。 */
export function managedDesignHistory(runtime: Pick<RuntimeHost, "attachHistoryWindow">, cwd: string) {
	const sessions = new WeakMap<AbortSignal, ReturnType<typeof open>>();
	const permitted = () => isSystemPluginId(design) && pluginAgentContributionService.canInvokeHook(design);
	async function open(sessionId: string, connection: AbortSignal) {
		const create = createDesktopPluginHookAdapterFactory({
			scenario: "project",
			canInvoke: (id) => id === design && permitted(),
		});
		const adapter = await create({
			cwd,
			configLayers: [],
			onDiagnostic: () => log.warn("Design history diagnostic"),
			onFailedRun: (run) => log.warn("Design history notification failed", { event: run.eventName }),
		});
		if (!adapter || connection.aborted) return;
		const base = { cwd, sessionId, permissionMode: "default" as const, transcriptPath: null };
		let model: string | undefined;
		let pending = Promise.resolve();
		let detach: (() => void) | undefined;
		connection.addEventListener(
			"abort",
			() => {
				detach?.();
				void pending
					.then(async () => {
						if (model && permitted())
							await adapter.dispatch({ ...base, model, eventName: "SessionEnd", cause: "dispose" });
					})
					.catch(() => log.warn("Design history cleanup failed"))
					.finally(() => adapter.resetSessionState?.());
			},
			{ once: true },
		);
		return async (turnId: string, modelKey: string, signal: AbortSignal, confirm: ConfirmOperation) => {
			await pending;
			if (signal.aborted || connection.aborted || !permitted()) return;
			let title = "";
			let submitted = false;
			const done = new AbortController();
			const active = AbortSignal.any([signal, done.signal]);
			// 只取当前轮已提交的用户行，内部续跑、历史和附件均不作为标题来源。
			const attachment = runtime.attachHistoryWindow(sessionId, (event) => {
				if (!("turnId" in event) || event.turnId !== turnId) return;
				if (event.type === "conversation.message.appended" && event.message.role === "user") {
					const content = event.message.content;
					const text = typeof content === "string" ? content : content.find((part) => part.type === "text")?.text;
					title = text?.trim().split("\n", 1)[0].replace(/\s+/g, " ").slice(0, 61) ?? "";
				}
				if (
					event.type !== "conversation.turn.completed" &&
					event.type !== "conversation.turn.cancelled" &&
					event.type !== "conversation.turn.failed"
				)
					return;
				done.abort();
				detach?.();
				if (!submitted || event.type !== "conversation.turn.completed" || signal.aborted || !permitted()) {
					adapter.releaseTurn?.(turnId);
					return;
				}
				// tools.retire 也会在失败、取消时发生，不能把它当成自然完成。
				pending = adapter
					.dispatch(
						{
							...base,
							model: modelKey,
							turnId,
							eventName: "Stop",
							stopHookActive: false,
							lastAssistantMessage: null,
						},
						signal,
					)
					.then(
						() => undefined,
						() => log.warn("Design history completion failed"),
					)
					.finally(() => adapter.releaseTurn?.(turnId));
			});
			if (!attachment) return;
			const unsubscribe = () => {
				signal.removeEventListener("abort", revoke);
				attachment.unsubscribe();
				if (detach === unsubscribe) detach = undefined;
			};
			function revoke() {
				unsubscribe();
				adapter?.releaseTurn?.(turnId);
			}
			detach = unsubscribe;
			signal.addEventListener("abort", revoke, { once: true });
			try {
				if (attachment.runningTurnId !== turnId || !title || active.aborted) return;
				const event = { ...base, model: modelKey, turnId, eventName: "UserPromptSubmit" as const, prompt: title };
				if (
					!adapter.supports(event) ||
					!(await confirm(mainT("runtime.projectDesignHistory", { cwd, title }), active))
				)
					return;
				if (active.aborted || !permitted()) return;
				model = modelKey;
				const result = await adapter.dispatch(event, active);
				submitted = !active.aborted && result.runs.some((run) => run.status === "Completed");
			} finally {
				if (!submitted) revoke();
			}
		};
	}
	return async (
		sessionId: string,
		connection: AbortSignal,
		turnId: string,
		model: string,
		signal: AbortSignal,
		confirm: ConfirmOperation,
	) => {
		if (!permitted()) return;
		const session = sessions.get(connection) ?? open(sessionId, connection);
		sessions.set(connection, session);
		await (await session)?.(turnId, model, signal, confirm);
	};
}
