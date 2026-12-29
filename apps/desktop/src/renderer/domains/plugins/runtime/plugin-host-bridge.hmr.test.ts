import { beforeEach, describe, expect, it, vi } from "vitest";

const RUNTIME_STATE_KEY = "__piSquarePluginHostBridgeRuntimeState_v2";

vi.mock("./PluginModelPicker", () => ({
	PluginModelPicker: () => null,
}));

vi.mock("@shared/store/atoms", async () => {
	const { atom } = await import("jotai");
	return {
		activeSessionAtom: atom(null),
		chatMessagesAtom: atom([]),
		inputValueAtom: atom(""),
		isStreamingAtom: atom(false),
		languageAtom: atom("zh"),
		openSessionFnRef: { current: null },
		pluginConversationOverrideAtom: atom(null),
		promptAttachmentAtom: atom(null),
		selectedModelAtom: atom(null),
		sessionExecutionModeAtom: atom("workspace-write"),
	};
});

beforeEach(() => {
	vi.restoreAllMocks();
	vi.resetModules();
	delete (globalThis as unknown as Record<string, unknown>)[RUNTIME_STATE_KEY];
});

describe("plugin host bridge HMR lifecycle", () => {
	it.each(["AgentTool", "AgentHook", "Continuation", "SystemPrompt"] as const)(
		"%s 同步抛错时回传原请求错误，下一次调用不继承失败",
		async (kind) => {
			const listeners = new Map<string, (payload: unknown) => void>();
			const receipts: unknown[] = [];
			const plugins: Record<string, unknown> = {};
			for (const name of [
				"AgentToolRequest",
				"AgentHookRequest",
				"AgentHandlerReleased",
				"AppActionRequest",
				"AppActionCancel",
				"ContinuationRequest",
				"SystemPromptRequest",
				"MediaProviderRequest",
				"OcrProviderRequest",
				"OcrProviderCancel",
			]) {
				plugins[`on${name}`] = (listener: (payload: unknown) => void) => listeners.set(name, listener);
			}
			plugins[`respond${kind}`] = async (id: string, result: unknown) => {
				receipts.push({ id, result });
			};
			vi.stubGlobal("window", { piSquare: { plugins } });
			const bridge = await import("./plugin-host-bridge.js");
			bridge.installPluginHostBridge();
			let attempts = 0;
			const registration = {
				pluginId: "test",
				handlerId: "handler",
				activationId: "active",
				api: {} as never,
				handler() {
					if (++attempts === 1) throw new Error("sync failure");
					return null;
				},
			};
			if (kind === "AgentTool") bridge.registerPluginAgentToolHandler({ ...registration, toolId: "test" });
			else if (kind === "AgentHook")
				bridge.registerPluginAgentHookHandler({
					...registration,
					handler: () => {
						registration.handler();
					},
				});
			else if (kind === "Continuation") bridge.registerPluginContinuationHandler(registration);
			else
				bridge.registerPluginSystemPromptHandler({
					...registration,
					handler: () => {
						registration.handler();
					},
				});
			const receive = listeners.get(`${kind}Request`)!;
			for (const requestId of ["first", "next"])
				receive({
					requestId,
					pluginId: "test",
					handlerId: "handler",
					activationId: "active",
					session: { id: "s", cwd: "cwd", scenario: "project" },
				});
			await vi.waitFor(() => expect(receipts).toHaveLength(2));
			expect(receipts[0]).toEqual({ id: "first", result: { error: "sync failure" } });
			expect(receipts[1]).toMatchObject({
				id: "next",
				result: { value: kind === "SystemPrompt" ? [] : kind === "AgentHook" ? undefined : null },
			});
			expect(attempts).toBe(2);
		},
	);

	it("reuses handlers and IPC listener guards when the bridge module is evaluated again", async () => {
		const toolRequestListeners: Array<(request: unknown) => void> = [];
		const ocrRequestListeners: Array<(request: unknown) => void> = [];
		const ocrCancelListeners: Array<(request: { requestId: string }) => void> = [];
		const respondAgentTool = vi.fn(async () => undefined);
		const respondOcrProvider = vi.fn(async () => undefined);
		const plugins = {
			onAgentToolRequest: (listener: (request: unknown) => void) => {
				toolRequestListeners.push(listener);
				return () => undefined;
			},
			onAgentHookRequest: () => () => undefined,
			onAgentHandlerReleased: () => () => undefined,
			onAppActionRequest: () => () => undefined,
			onAppActionCancel: () => () => undefined,
			onContinuationRequest: () => () => undefined,
			onSystemPromptRequest: () => () => undefined,
			onMediaProviderRequest: () => () => undefined,
			onOcrProviderRequest: (listener: (request: unknown) => void) => {
				ocrRequestListeners.push(listener);
				return () => undefined;
			},
			onOcrProviderCancel: (listener: (request: { requestId: string }) => void) => {
				ocrCancelListeners.push(listener);
				return () => undefined;
			},
			respondAgentTool,
			respondOcrProvider,
		};
		vi.stubGlobal("window", {
			piSquare: {
				plugins,
				session: { subscribe: async () => () => undefined },
			},
		});

		const first = await import("./plugin-host-bridge.js");
		first.installPluginHostBridge();
		first.registerPluginAgentToolHandler({
			pluginId: "demo",
			toolId: "inspect",
			handlerId: "inspect:handler",
			activationId: "activation-1",
			handler: async () => ({ ok: true }),
			api: {} as never,
		});
		let ocrSignal: AbortSignal | undefined;
		let finishOcr: (() => void) | undefined;
		const ocrCompletion = new Promise<void>((resolve) => {
			finishOcr = resolve;
		});
		first.registerPluginOcrProviderHandler({
			pluginId: "demo",
			handlerId: "ocr:handler",
			registration: {
				id: "ocr",
				displayName: "OCR",
				protocolVersion: 1,
				processing: "local",
				execution: "sync",
				input: {
					kinds: ["image"],
					mimeTypes: ["image/png"],
					acceptsInlineBytes: true,
					acceptsUrl: false,
				},
				output: {
					granularities: ["text"],
					supportsConfidence: false,
					supportsPolygon: false,
					supportsLanguageDetection: false,
				},
				recognize: async (_request, context) => {
					ocrSignal = context.signal;
					await ocrCompletion;
					return { protocolVersion: 1, items: [{ id: "input-1", status: "cancelled" }] };
				},
			},
		});

		vi.resetModules();
		const reloaded = await import("./plugin-host-bridge.js");
		reloaded.installPluginHostBridge();

		expect(toolRequestListeners).toHaveLength(1);
		expect(ocrRequestListeners).toHaveLength(1);
		expect(ocrCancelListeners).toHaveLength(1);
		toolRequestListeners[0]?.({
			requestId: "request-1",
			pluginId: "demo",
			toolId: "inspect",
			toolName: "demo_inspect",
			handlerId: "inspect:handler",
			activationId: "activation-1",
			settings: {},
			input: {},
			session: { id: "session-1", cwd: "C:/workspace", scenario: "project" },
			model: { provider: "test", id: "test", api: "test", input: [] },
			conversation: { messages: [], messageCount: 0 },
			runtime: { activeToolNames: ["demo_inspect"], availableToolNames: ["demo_inspect"], runIndex: 0 },
			trigger: { kind: "tool-call", timestamp: 1, toolCallId: "call-1" },
		});

		await vi.waitFor(() => {
			expect(respondAgentTool).toHaveBeenCalledTimes(1);
		});
		expect(respondAgentTool).toHaveBeenCalledWith("request-1", {
			value: { ok: true },
			effects: [],
		});

		ocrRequestListeners[0]?.({
			requestId: "ocr-request-1",
			pluginId: "demo",
			handlerId: "ocr:handler",
			input: { inputs: [{ id: "input-1", mimeType: "image/png" }] },
		});
		await vi.waitFor(() => expect(ocrSignal).toBeDefined());
		ocrCancelListeners[0]?.({ requestId: "ocr-request-1" });
		expect(ocrSignal?.aborted).toBe(true);
		finishOcr?.();
		await vi.waitFor(() => {
			expect(respondOcrProvider).toHaveBeenCalledWith("ocr-request-1", {
				value: { protocolVersion: 1, items: [{ id: "input-1", status: "cancelled" }] },
			});
		});
	});
});
