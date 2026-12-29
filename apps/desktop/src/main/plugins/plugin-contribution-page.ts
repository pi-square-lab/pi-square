import { randomUUID } from "node:crypto";
import type {
	AgentPluginContinuationResult,
	AgentPluginHandlerResult,
	AgentPluginSystemPromptInvocation,
} from "@pi-square/coding-agent/plugin-runtime";
import type { IpcMainInvokeEvent, WebContents } from "electron";
import { PLUGIN_CONTRIBUTION_CHANNELS as channels } from "../../shared/plugin-ipc.js";
import { getAppLogger } from "../logger.js";
import type { DesktopPluginAgentHandlerKind } from "./coding-agent-handler-registry.js";
import { setDesktopPluginHookInvoker } from "./coding-agent-hook-invocation.js";
import { listPlugins, pluginAgentContributionService } from "./plugin-catalog.js";
import { getDesktopCodingAgentPluginRuntimeSource } from "./plugin-runtime-service.js";
import {
	PLUGIN_TOOL_RENDERER_LOADING_MESSAGE,
	PluginToolRendererHostLifecycle,
} from "./plugin-tool-renderer-host-lifecycle.js";
import {
	filterSystemPromptInvocationForPlugin,
	normalizeDynamicSystemPromptOperations,
} from "./system-prompt-operations.js";

type Kind = DesktopPluginAgentHandlerKind | "hook";
type Sender = Pick<IpcMainInvokeEvent, "sender" | "senderFrame">;
type Handler = Pick<AgentPluginSystemPromptInvocation, "pluginId" | "handlerId" | "activationId">;
const log = getAppLogger("plugin");
const requests = {
	tool: channels.TOOL_REQUEST,
	hook: channels.HOOK_REQUEST,
	continuation: channels.CONTINUATION_REQUEST,
	"system-prompt": channels.SYSTEM_PROMPT_REQUEST,
} satisfies Record<Kind, string>;

function authorize(kind: Kind, { pluginId, handlerId, activationId }: Handler) {
	const reason =
		kind === "hook"
			? pluginAgentContributionService.readHookInvocationRejection(pluginId, handlerId, activationId)
			: pluginAgentContributionService.readHandlerInvocationRejection(kind, pluginId, handlerId, activationId);
	if (reason) throw new Error(reason);
}

function installed(id: string) {
	const plugin = listPlugins().find((item) => item.id === id);
	if (!plugin) throw new Error(`Plugin not found: ${id}`);
	return plugin;
}

function continuation(value: unknown): AgentPluginContinuationResult | null {
	if (value == null) return null;
	if (typeof value !== "object" || !("text" in value) || typeof value.text !== "string")
		throw new Error("Plugin continuation returned an invalid result");
	return {
		text: value.text,
		idempotencyKey:
			"idempotencyKey" in value && typeof value.idempotencyKey === "string" ? value.idempotencyKey : undefined,
	};
}

/** 贡献注册可以跨页面存在；就绪、单次回执和在途调用只能属于当前主文档。 */
export function bindPluginContributionPage(webContents: WebContents) {
	const source = getDesktopCodingAgentPluginRuntimeSource();
	const tools = new PluginToolRendererHostLifecycle({
		onBusyChange(busy) {
			if (!webContents.isDestroyed()) webContents.setBackgroundThrottling(!busy);
		},
	});
	const pending = new Map<string, { kind: Kind; finish(result: unknown): void; retire(error: Error): void }>();
	// 主窗口先开始加载再注册 IPC。注册时可能已错过 did-navigate，不能用子资源
	// 是否加载完成来丢弃当前主帧唯一的就绪报告。跨文档导航等提交或明确核实原页未被替换。
	let committed = !webContents.isDestroyed() && !webContents.isWaitingForResponse();
	let readyFrame: WebContents["mainFrame"] | undefined;
	let suspended:
		| {
				frame: WebContents["mainFrame"];
				originalUrl: string;
				targetUrl: string;
				wasReady: boolean;
				cancelled: boolean;
		  }
		| undefined;
	let disposed = false;
	function owner(event: Sender) {
		return (
			!disposed &&
			committed &&
			event.sender === webContents &&
			!webContents.isDestroyed() &&
			!!event.senderFrame &&
			event.senderFrame === webContents.mainFrame
		);
	}
	function active() {
		return !!readyFrame && !webContents.isDestroyed() && readyFrame === webContents.mainFrame;
	}
	function retire(reason: string) {
		committed = false;
		readyFrame = undefined;
		for (const item of [...pending.values()]) item.retire(new Error(reason));
	}
	function loading() {
		retire(PLUGIN_TOOL_RENDERER_LOADING_MESSAGE);
		tools.markLoading();
	}
	function unavailable() {
		suspended = undefined;
		retire("Plugin host renderer is unavailable");
		tools.markUnavailable();
	}
	function navigate(details: { isMainFrame: boolean; isSameDocument: boolean; url: string }) {
		if (!details.isMainFrame || details.isSameDocument) return;
		// 只记住已提交原页。重叠导航无法唯一关联取消事件，等下一次正式提交。
		const frame = committed && !webContents.isDestroyed() ? webContents.mainFrame : undefined;
		suspended = frame
			? { frame, originalUrl: frame.url, targetUrl: details.url, wasReady: frame === readyFrame, cancelled: false }
			: undefined;
		loading();
	}
	function provisionalFailure(
		_event: unknown,
		errorCode: number,
		_description: string,
		url: string,
		isMainFrame: boolean,
	) {
		if (!isMainFrame || !suspended) return;
		// Chromium ERR_ABORTED；普通加载失败可能提交错误页，不能据此恢复。
		if (errorCode !== -3 || suspended.targetUrl !== url) suspended = undefined;
		else suspended.cancelled = true;
	}
	function restoreCancelledPage() {
		if (
			!suspended?.cancelled ||
			disposed ||
			webContents.isDestroyed() ||
			webContents.isLoadingMainFrame() ||
			webContents.isWaitingForResponse()
		)
			return;
		const { frame, originalUrl, wasReady } = suspended;
		suspended = undefined;
		if (frame !== webContents.mainFrame || frame.isDestroyed() || frame.detached || frame.url !== originalUrl) return;
		committed = true;
		if (wasReady) {
			readyFrame = frame;
			tools.markReady();
		}
	}
	function committedPage() {
		suspended = undefined;
		if (readyFrame) loading();
		committed = true;
	}
	webContents.on("did-start-navigation", navigate);
	webContents.on("did-navigate", committedPage);
	webContents.on("did-fail-provisional-load", provisionalFailure);
	webContents.on("did-stop-loading", restoreCancelledPage);
	webContents.on("render-process-gone", unavailable);
	webContents.on("destroyed", unavailable);

	function invoke<T>(
		kind: Kind,
		request: Handler,
		signal: AbortSignal | undefined,
		decode: (value: unknown, effects: unknown) => T,
		onCancel?: () => T,
	): Promise<T> {
		return new Promise<T>((resolve, reject) => {
			authorize(kind, request);
			const id = randomUUID();
			let release: (() => void) | undefined;
			function cleanup() {
				pending.delete(id);
				signal?.removeEventListener("abort", abort);
				release?.();
			}
			function cancel(error: Error) {
				cleanup();
				if (onCancel) resolve(onCancel());
				else reject(error);
			}
			function abort() {
				cancel(
					signal?.reason instanceof Error ? signal.reason : new Error(`Plugin ${kind} invocation was aborted`),
				);
			}
			if (signal?.aborted) return abort();
			if (!active())
				return cancel(
					new Error(
						webContents.isDestroyed()
							? "Plugin host renderer is unavailable"
							: PLUGIN_TOOL_RENDERER_LOADING_MESSAGE,
					),
				);
			function finish(result: unknown) {
				cleanup();
				try {
					if (!result || typeof result !== "object" || Array.isArray(result))
						throw new Error(`Invalid plugin ${kind} response`);
					if ("error" in result) throw new Error(String(result.error ?? `Plugin ${kind} failed`));
					authorize(kind, request);
					resolve(
						decode(
							"value" in result ? result.value : undefined,
							"effects" in result ? (result.effects ?? []) : [],
						),
					);
				} catch (error) {
					if (kind === "system-prompt")
						log.warn("[plugin-system-prompt] renderer result rejected", {
							requestId: id,
							pluginId: request.pluginId,
						});
					reject(error);
				}
			}
			if (kind === "tool") {
				const lease = tools.acquire(cancel);
				if (!lease.ok) return cancel(lease.error);
				release = lease.release;
			}
			pending.set(id, { kind, finish, retire: cancel });
			signal?.addEventListener("abort", abort, { once: true });
			try {
				webContents.send(requests[kind], { ...request, requestId: id });
			} catch (error) {
				cleanup();
				reject(error);
			}
		});
	}
	source.setToolInvoker((request, signal) =>
		invoke("tool", request, signal, (value, effects) => ({
			value,
			effects: normalizeDynamicSystemPromptOperations(installed(request.pluginId), effects),
		})),
	);
	setDesktopPluginHookInvoker((request, signal) =>
		webContents.isDestroyed() ? Promise.resolve(undefined) : invoke("hook", request, signal, (value) => value),
	);
	const empty = (): AgentPluginHandlerResult<null> => ({ value: null, effects: [] });
	source.setContinuationInvoker((request, signal) =>
		webContents.isDestroyed()
			? Promise.resolve(empty())
			: invoke<AgentPluginHandlerResult<AgentPluginContinuationResult | null>>(
					"continuation",
					request,
					signal,
					(value, effects) => ({
						value: continuation(value),
						effects: normalizeDynamicSystemPromptOperations(installed(request.pluginId), effects),
					}),
					empty,
				),
	);
	source.setSystemPromptInvoker(async (request, signal) => {
		if (webContents.isDestroyed()) return [];
		const filtered = filterSystemPromptInvocationForPlugin(installed(request.pluginId), request);
		return invoke("system-prompt", filtered, signal, (value) =>
			normalizeDynamicSystemPromptOperations(installed(request.pluginId), value),
		);
	});
	return {
		ready(event: Sender) {
			if (suspended && event.sender === webContents && event.senderFrame === suspended.frame) restoreCancelledPage();
			if (!owner(event)) return;
			readyFrame = webContents.mainFrame;
			tools.markReady();
		},
		respond(event: Sender, kind: Kind, id: string, result: unknown) {
			if (!owner(event) || !active()) return;
			const item = pending.get(id);
			if (item?.kind === kind) item.finish(result);
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			webContents.removeListener("did-start-navigation", navigate);
			webContents.removeListener("did-navigate", committedPage);
			webContents.removeListener("did-fail-provisional-load", provisionalFailure);
			webContents.removeListener("did-stop-loading", restoreCancelledPage);
			suspended = undefined;
			webContents.removeListener("render-process-gone", unavailable);
			webContents.removeListener("destroyed", unavailable);
			retire("Plugin host renderer was disposed");
			tools.dispose();
			source.setToolInvoker(undefined);
			setDesktopPluginHookInvoker(undefined);
			source.setContinuationInvoker(undefined);
			source.setSystemPromptInvoker(undefined);
		},
	};
}
