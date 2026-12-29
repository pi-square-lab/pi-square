import { describe, expect, it, vi } from "vitest";
import {
	RuntimeHost,
	type RuntimeHostSessionAssembly,
	type RuntimeHostSessionBackend,
	type RuntimeSessionCreateRequest,
	type SessionEvent,
} from "../../src/index.js";
import type { SessionContextRecord } from "../../src/kernel/index.js";

it("重开不扫描旧历史或覆盖后端已经恢复的默认模型", async () => {
	const base = assembly("resume");
	const readHistory = vi.fn(() => []);
	const readDocument = vi.fn((): never => {
		throw new Error("No history access");
	});
	const selectModel = vi.fn(async () => {});
	const host = new RuntimeHost({
		sessionBackend: {
			createAssembly: async () => ({
				...base,
				conversationView: { readDocument },
				historyReader: { readHistory },
				modelController: { ...base.modelController, selectModel },
			}),
		},
	});
	try {
		const { sessionId } = await host.createSession({ sessionPath: "sessions/resume.pi" });
		expect(host.getState(sessionId).sessionId).toBe("resume");
		expect(readDocument).not.toHaveBeenCalled();
		expect(readHistory).not.toHaveBeenCalled();
		expect(selectModel).not.toHaveBeenCalled();
	} finally {
		await host.close();
	}
});

describe("RuntimeHost session admission", () => {
	it("coalesces concurrent creation requests for the same persisted Session path", async () => {
		const entered = deferred();
		const proceed = deferred();
		const createAssembly = vi.fn(async (request: RuntimeSessionCreateRequest) => {
			entered.resolve();
			await proceed.promise;
			const created = assembly("session-shared");
			return {
				...created,
				lifecycle: { ...created.lifecycle, sessionPath: request.sessionPath },
			};
		});
		const sessionBackend: RuntimeHostSessionBackend = { createAssembly };
		const runtime = new RuntimeHost({ sessionBackend });
		const config = { sessionPath: "C:/sessions/shared.pi" };

		const first = runtime.createSession(config);
		await entered.promise;
		const second = runtime.createSession(config);

		expect(createAssembly).toHaveBeenCalledOnce();
		proceed.resolve();
		expect(await Promise.all([first, second])).toEqual([
			{ sessionId: "session-shared" },
			{ sessionId: "session-shared" },
		]);

		await runtime.close();
	});

	describe("when a persisted path resolves to another open Session file", () => {
		const logicalPath = "C:/sessions/alias.pi";
		const canonicalPath = "C:/sessions/family-a.pi";

		// 生产 Backend 对同一 Session id 只允许一个活动组合；第二次组合会直接失败。
		// 假 Backend 记下当前打开的组合（Session id → 文件），关闭时移除。
		function importingRuntime() {
			const openAssemblies = new Map<string, string | undefined>();
			const createAssembly = async (request: RuntimeSessionCreateRequest) => {
				if (request.sessionPath !== canonicalPath) throw new Error(`unexpected path: ${request.sessionPath}`);
				if (openAssemblies.has("family-a")) {
					throw new Error("Coding Agent image configuration scope is already registered: family-a");
				}
				openAssemblies.set("family-a", request.sessionPath);
				const created = assembly("family-a");
				return {
					...created,
					lifecycle: {
						...created.lifecycle,
						sessionPath: canonicalPath,
						dispose: async () => {
							openAssemblies.delete("family-a");
						},
					},
				};
			};
			const resolvedPaths: string[] = [];
			const resolveSessionPath = async ({ sessionPath }: { sessionPath: string }) => {
				resolvedPaths.push(sessionPath);
				return sessionPath === logicalPath ? canonicalPath : sessionPath;
			};
			const runtime = new RuntimeHost({ sessionBackend: { createAssembly }, resolveSessionPath });
			return { runtime, openAssemblies, resolvedPaths };
		}

		it("reuses the Session already open from the canonical file", async () => {
			const { runtime, openAssemblies } = importingRuntime();

			await expect(runtime.createSession({ sessionPath: canonicalPath })).resolves.toEqual({
				sessionId: "family-a",
			});
			await expect(runtime.createSession({ sessionPath: logicalPath })).resolves.toEqual({
				sessionId: "family-a",
			});

			expect(openAssemblies).toEqual(new Map([["family-a", canonicalPath]]));
			await runtime.close();
			expect(openAssemblies.size).toBe(0);
		});

		it("reuses the Session when the same logical path is reopened", async () => {
			const { runtime, openAssemblies } = importingRuntime();

			await runtime.createSession({ sessionPath: logicalPath });
			await expect(runtime.createSession({ sessionPath: logicalPath })).resolves.toEqual({
				sessionId: "family-a",
			});

			// 唯一打开的组合落在导入后的文件上，而不是历史路径。
			expect(openAssemblies).toEqual(new Map([["family-a", canonicalPath]]));
			expect(runtime.getSessionView("family-a").sessionPath).toBe(canonicalPath);
			await runtime.close();
			expect(openAssemblies.size).toBe(0);
		});

		it("coalesces concurrent opens of the logical and canonical paths", async () => {
			const { runtime, openAssemblies, resolvedPaths } = importingRuntime();

			const results = await Promise.all([
				runtime.createSession({ sessionPath: logicalPath }),
				runtime.createSession({ sessionPath: canonicalPath }),
				runtime.createSession({ sessionPath: logicalPath }),
			]);

			expect(results).toEqual([{ sessionId: "family-a" }, { sessionId: "family-a" }, { sessionId: "family-a" }]);
			expect(openAssemblies).toEqual(new Map([["family-a", canonicalPath]]));
			// 同一路径的并发请求只解析一次，迁移不会被并发触发。
			expect(resolvedPaths.filter((path) => path === logicalPath)).toHaveLength(1);
			await runtime.close();
			expect(openAssemblies.size).toBe(0);
		});
	});

	it.each(["unsupported", "failed"])("不在未建立窗口时留下订阅：%s", async (mode) => {
		const base = assembly("window");
		let publish!: (event: SessionEvent) => void;
		const runtime = new RuntimeHost({
			sessionBackend: {
				createAssembly: async () => ({
					...base,
					conversationView:
						mode === "failed"
							? {
									readDocument: () => {
										throw new Error("projection unavailable");
									},
								}
							: undefined,
					corePorts: {
						...base.corePorts,
						eventStream: {
							subscribe(handler) {
								publish = handler;
								return () => {};
							},
						},
					},
				}),
			},
		});
		try {
			const { sessionId } = await runtime.createSession();
			const received: SessionEvent[] = [];
			const attachWindow = () => runtime.attachHistoryWindow(sessionId, (event) => received.push(event));
			if (mode === "unsupported") {
				expect(runtime.getHistoryWindowVersion(sessionId)).toBeUndefined();
				expect(attachWindow()).toBeUndefined();
				expect(received).toEqual([]);
			} else {
				expect(attachWindow).toThrow("projection unavailable");
				received.length = 0;
			}
			const fullEvents: SessionEvent[] = [];
			const full = runtime.attach(sessionId, (event) => fullEvents.push(event));
			expect(full.history).toEqual([]);
			publish({ type: "conversation.turn.started", sessionId, turnId: "live" } as SessionEvent);
			expect(fullEvents.at(-1)).toMatchObject({ type: "conversation.turn.started", turnId: "live" });
			expect(received).toEqual([]);
			full.unsubscribe();
		} finally {
			await runtime.close();
		}
	});

	it("exposes a session-scoped view without creating a second lifecycle owner", async () => {
		const dispose = vi.fn(async () => {});
		const retry = vi.fn(async () => {});
		const sessionBackend: RuntimeHostSessionBackend = {
			createAssembly: async () => ({
				...assembly("session-view"),
				lifecycle: { sessionId: "session-view", sessionPath: "C:/sessions/view.jsonl", dispose },
				corePorts: {
					...assembly("session-view").corePorts,
					turnControl: {
						...assembly("session-view").corePorts.turnControl,
						retry,
					},
				},
			}),
		};
		const runtime = new RuntimeHost({ sessionBackend });
		const { sessionId } = await runtime.createSession();
		const session = runtime.getSessionView(sessionId);

		expect(session.sessionId).toBe("session-view");
		expect(session.sessionPath).toBe("C:/sessions/view.jsonl");
		expect(session.readState().isStreaming).toBe(false);
		await session.retry();
		expect(retry).toHaveBeenCalledOnce();

		await session.dispose();
		expect(dispose).toHaveBeenCalledOnce();
		expect(() => session.readState()).toThrow("Session not found");
	});

	it.each([true, false])("忙时只核对后端已知的请求，不准入新输入（支持回执=%s）", async (enabled) => {
		const base = assembly("busy");
		const host = new RuntimeHost({
			sessionBackend: {
				createAssembly: async () => ({
					...base,
					corePorts: {
						...base.corePorts,
						stateReader: {
							...base.corePorts.stateReader,
							readState: () => ({ ...base.corePorts.stateReader.readState(), isStreaming: true }),
						},
						turnControl: {
							...base.corePorts.turnControl,
							prompt: async () => {
								throw new Error("Unexpected new admission");
							},
							replayPrompt: enabled
								? async (request) =>
										request.messageId === "known" ? { status: "completed", turnId: "original" } : undefined
								: undefined,
						},
					},
				}),
			},
		});
		try {
			const { sessionId } = await host.createSession();
			const previous = host.prompt(sessionId, { text: "question", messageId: "known" });
			if (enabled) await expect(previous).resolves.toMatchObject({ status: "completed", turnId: "original" });
			else await expect(previous).rejects.toMatchObject({ code: "SESSION_BUSY" });
			await expect(host.prompt(sessionId, { text: "new", messageId: "unknown" })).rejects.toMatchObject({
				code: "SESSION_BUSY",
			});
		} finally {
			await host.close();
		}
	});

	it.each(["prompt", "promptWhenAvailable"] as const)(
		"%s 不把缺失的后端回执变成成功，也不自动补发",
		async (method) => {
			const target = assembly("missing-receipt");
			const submitted: string[] = [];
			// 模拟实际交付时缺失结果的宿主边界，不依赖编译期的端口保证。
			Object.assign(target.corePorts.turnControl, {
				[method]: async ({ text }: { text: string }) => {
					submitted.push(text);
				},
			});
			const host = new RuntimeHost({ sessionBackend: { createAssembly: async () => target } });
			try {
				const { sessionId } = await host.createSession();
				await expect(host[method](sessionId, { text: "submit once" })).rejects.toMatchObject({
					code: "INTERNAL_ERROR",
					retryable: false,
				});
				expect(submitted).toEqual(["submit once"]);
			} finally {
				await host.close();
			}
		},
	);

	it("forwards waiting prompt admission with its context and cancellation owner", async () => {
		const promptWhenAvailable = vi.fn(async () => ({ status: "completed" as const, turnId: "turn-1" }));
		const base = assembly("session-waiting-prompt");
		const sessionBackend: RuntimeHostSessionBackend = {
			createAssembly: async () => ({
				...base,
				corePorts: {
					...base.corePorts,
					turnControl: { ...base.corePorts.turnControl, promptWhenAvailable },
				},
			}),
		};
		const runtime = new RuntimeHost({ sessionBackend });
		const { sessionId } = await runtime.createSession();
		const controller = new AbortController();
		const context: readonly SessionContextRecord[] = [
			{
				type: "test.context",
				content: [{ type: "text", text: "attached" }],
				modelVisible: false,
			},
		];

		await expect(
			runtime.promptWhenAvailable(sessionId, { text: "continue", context }, controller.signal),
		).resolves.toEqual({ status: "completed", turnId: "turn-1" });
		expect(promptWhenAvailable).toHaveBeenCalledWith(
			{
				text: "continue",
				context,
				images: undefined,
				streamingBehavior: undefined,
				promptRef: undefined,
				attachments: undefined,
				modelKey: undefined,
				reasoning: undefined,
				metadata: undefined,
			},
			controller.signal,
		);
		await runtime.close();
	});

	it("forwards the caller's message id so the durable user message keeps the optimistic identity", async () => {
		const prompt = vi.fn(async () => ({ status: "queued" as const, pendingCount: 1, queueItemId: "q-1" }));
		const promptWhenAvailable = vi.fn(async () => ({ status: "completed" as const, turnId: "turn-1" }));
		const base = assembly("session-message-id");
		const sessionBackend: RuntimeHostSessionBackend = {
			createAssembly: async () => ({
				...base,
				corePorts: {
					...base.corePorts,
					turnControl: { ...base.corePorts.turnControl, prompt, promptWhenAvailable },
				},
			}),
		};
		const runtime = new RuntimeHost({ sessionBackend });
		const { sessionId } = await runtime.createSession();

		await runtime.prompt(sessionId, { text: "queued", messageId: "user-7", streamingBehavior: "followUp" });
		await runtime.promptWhenAvailable(sessionId, { text: "waiting", messageId: "user-8" });

		expect(prompt).toHaveBeenCalledWith(expect.objectContaining({ messageId: "user-7" }));
		expect(promptWhenAvailable).toHaveBeenCalledWith(expect.objectContaining({ messageId: "user-8" }), undefined);
		await runtime.close();
	});
});

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((complete) => {
		resolve = complete;
	});
	return { promise, resolve };
}

function assembly(sessionId: string): RuntimeHostSessionAssembly {
	return {
		lifecycle: { sessionId, sessionPath: undefined, dispose: async () => {} },
		historyReader: { readHistory: () => [] },
		historyController: {
			navigateForEdit: async () => ({ text: "", cancelled: false }),
			switchBranch: async () => ({ leafId: "" }),
			appendBranchSummary: async () => ({ entryId: "" }),
			deleteMessage: async () => ({ leafId: null }),
			replaceLastUserMessage: async () => ({ leafId: null }),
			forkSession: async () => ({ path: "", text: "" }),
			setName: async () => {},
		},
		executionController: { isBusy: () => false, reconfigure: async () => {} },
		workspaceView: { readWorkingDirectory: () => undefined },
		configurationController: {
			setSteeringMode: () => {},
			setFollowUpMode: () => {},
		},
		modelController: {
			selectModel: async () => {},
			setThinkingLevel: () => {},
			refreshAuth: async () => {},
		},
		modelView: {
			readCurrentModel: () => undefined,
			refreshAvailableModels: () => {},
			readAvailableModels: () => [],
			resolveApiKey: async () => undefined,
		},
		corePorts: {
			turnControl: {
				prompt: async () => ({ status: "completed" as const }),
				promptWhenAvailable: async () => ({ status: "completed" as const }),
				continue: async () => {},
				retry: async () => {},
				abort: async () => {},
			},
			eventStream: { subscribe: () => () => {} },
			stateReader: {
				readState: () => ({
					thinkingLevel: "off",
					activeToolNames: [],
					isStreaming: false,
					messageCount: 0,
					contextPercent: 0,
					contextWindow: 0,
				}),
				readMessages: () => [],
			},
		},
	};
}
