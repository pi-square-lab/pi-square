import { describe, expect, it, vi } from "vitest";
import {
	RuntimeHost,
	type RuntimeHostSessionAssembly,
	type RuntimeHostSessionBackend,
	type RuntimeSessionQueueController,
	type SessionEvent,
	type SessionExecutionMode,
} from "../../src/index.js";

describe("RuntimeHost execution mode Turn boundary", () => {
	it("uses injected path services for session dedupe and working-directory preparation", async () => {
		const ensureDirectory = vi.fn(async () => {});
		let assemblyCount = 0;
		const host = new RuntimeHost({
			pathServices: {
				normalize: (path) => path.toLowerCase(),
				ensureDirectory,
			},
			sessionBackend: backend(() => {
				assemblyCount += 1;
				return assembly("session", {
					isBusy: () => false,
					reconfigure: async () => {},
					cwd: "/workspace",
					sessionPath: "/workspace/session.jsonl",
				});
			}),
		});

		await host.createSession({ sessionPath: "/WORKSPACE/SESSION.JSONL" });
		await host.createSession({ sessionPath: "/workspace/session.jsonl" });
		await host.prompt("session", { text: "hello" });

		expect(assemblyCount).toBe(1);
		expect(ensureDirectory).toHaveBeenCalledOnce();
		expect(ensureDirectory).toHaveBeenCalledWith("/workspace");
	});

	it("释放后同 ID 重开，旧 scoped view 不得取消或关闭新会话", async () => {
		const host = new RuntimeHost({
			sessionBackend: backend(() => assembly("same", { isBusy: () => false, reconfigure: async () => {} })),
		});
		try {
			const first = await host.createConversation({ sessionId: "same" });
			await host.disposeSession("same");
			const next = await host.createConversation({ sessionId: "same" });
			await expect(Promise.resolve().then(() => first.abort())).rejects.toMatchObject({ code: "SESSION_NOT_FOUND" });
			await expect(Promise.resolve().then(() => first.dispose())).rejects.toMatchObject({
				code: "SESSION_NOT_FOUND",
			});
			expect(next.sessionId).toBe("same");
		} finally {
			await host.close();
		}
	});

	it("delegates sandbox grant state to the injected platform store", () => {
		const revoke = vi.fn(() => true);
		const revokeAll = vi.fn(() => 1);
		const clear = vi.fn();
		const host = new RuntimeHost({
			sandboxGrantStore: {
				list: (sessionId) => [
					{
						id: "grant-1",
						sessionId,
						toolName: "read",
						capability: "file.read",
						grantRoot: "/workspace",
						firstTarget: "/workspace/file.txt",
						createdAt: 1,
					},
				],
				revoke,
				revokeAll,
				clear,
			},
		});

		expect(host.listSandboxGrants("session")).toEqual([
			expect.objectContaining({ id: "grant-1", sessionId: "session" }),
		]);
		expect(host.revokeSandboxGrant("session", "grant-1")).toBe(true);
		expect(host.revokeAllSandboxGrants("session")).toBe(1);
		expect(revoke).toHaveBeenCalledWith("session", "grant-1");
		expect(revokeAll).toHaveBeenCalledWith("session");
		expect(clear).not.toHaveBeenCalled();
	});

	it("无 Inbox 的账本可读空视图，不能伪造任何写入回执", async () => {
		const host = new RuntimeHost({
			sessionBackend: backend(() => assembly("empty", { isBusy: () => false, async reconfigure() {} })),
		});
		try {
			const { sessionId } = await host.createSession();
			expect(host.getQueueState(sessionId)).toEqual({ paused: false, entries: [] });
			await expect(host.queuePromptIfRunning(sessionId, { text: "not an input" })).rejects.toThrow(
				/queue capability/,
			);
			await expect(host.removeQueuedMessageAsync(sessionId, "missing")).rejects.toThrow(/queue capability/);
			await expect(host.recallQueuedMessageAsync(sessionId, "missing")).rejects.toThrow(/queue capability/);
			await expect(host.reorderQueuedMessagesAsync(sessionId, [])).rejects.toThrow(/queue capability/);
			await expect(host.clearQueueAsync(sessionId)).rejects.toThrow(/queue capability/);
			await expect(host.sendQueuedMessageNow(sessionId, "missing")).rejects.toThrow(/queue capability/);
			await expect(host.resumeQueue(sessionId)).rejects.toThrow(/queue capability/);
			await expect(host.queueSessionContextCompactionAsync(sessionId)).rejects.toThrow(/queue capability/);
		} finally {
			await host.close();
		}
	});

	it("后端自持久化的队列只在提交后应答，过期或失败都不重试同步命令", async () => {
		let revision = 0;
		let commit!: () => void;
		const gate = new Promise<void>((resolve) => {
			commit = resolve;
		});
		const failure = new Error("write failed");
		const saved: string[] = [];
		const queue: RuntimeSessionQueueController = {
			readSteeringMode: () => "all",
			readFollowUpMode: () => "all",
			readSteeringMessages: () => [],
			readFollowUpMessages: () => [],
			readPendingMessageCount: () => 0,
			sendQueuedNow: async () => "missing",
			resumeQueue: async () => {},
			readQueueState: () => ({ paused: false, entries: [], revision }),
			commands: {
				async enqueueContextCompaction(request, expected) {
					await gate;
					if (expected !== revision) throw new Error("revision changed");
					saved.push(request?.customInstructions ?? "");
					revision++;
					return { status: "queued", id: "barrier", pendingCount: 1 };
				},
				async reorderQueuedFollowUps(ids, expected) {
					await gate;
					if (expected !== revision) throw new Error("revision changed");
					saved.push(...ids);
				},
				async removeQueued() {
					throw failure;
				},
				async recallQueued(id, expected) {
					return { id, text: `draft-${expected}` };
				},
				async clear(expected) {
					return { steering: [], followUp: [`draft-${expected}`] };
				},
			},
		};
		const host = new RuntimeHost({
			sessionBackend: backend(() =>
				assembly("commit", { isBusy: () => false, async reconfigure() {}, queueController: queue }),
			),
		});
		try {
			const view = await host.createConversation();
			const id = view.sessionId;
			const request = { customInstructions: "保留" };
			let acknowledged = false;
			const pending = host.queueSessionContextCompactionAsync(id, request).then((result) => {
				acknowledged = true;
				return result;
			});
			const delayed = host.reorderQueuedMessagesAsync(id, ["stale"]);
			request.customInstructions = "错误";
			await host.recallQueuedMessageAsync(id, "other");
			expect(acknowledged).toBe(false);
			expect(saved).toEqual([]);
			commit();
			await expect(pending).resolves.toEqual({ status: "queued", id: "barrier", pendingCount: 1 });
			await expect(delayed).rejects.toThrow("revision changed");
			await expect(view.clearQueueAsync(0)).rejects.toThrow(/revision/i);
			const ids = ["keep"];
			const order = host.reorderQueuedMessagesAsync(id, ids, 1);
			ids.push("wrong");
			await order;
			expect(saved).toEqual(["保留", "keep"]);
			await expect(host.removeQueuedMessageAsync(id, "item")).rejects.toBe(failure);
			expect(await host.recallQueuedMessageAsync(id, "item")).toEqual({ id: "item", text: "draft-1" });
			expect(await view.clearQueueAsync()).toEqual({ steering: [], followUp: ["draft-1"] });
			await host.disposeSession(id);
			await expect(host.removeQueuedMessageAsync(id, "item")).rejects.toThrow();
		} finally {
			commit();
			await host.close();
		}
	});

	it("keeps a running Turn on its admitted mode and applies the update before the next Turn", async () => {
		let busy = true;
		const order: string[] = [];
		const reconfigure = vi.fn(async ({ mode }: { mode: SessionExecutionMode }) => {
			order.push(`reconfigure:${mode}`);
		});
		const host = new RuntimeHost({
			getDefaultExecutionMode: () => "sandbox",
			sessionBackend: backend(() =>
				assembly("session", {
					isBusy: () => busy,
					reconfigure,
					continueTurn: async () => {
						order.push("continue");
					},
				}),
			),
		});
		await host.createSession({});

		await host.setExecutionMode("session", "full-access");

		expect(reconfigure).not.toHaveBeenCalled();
		expect(host.getState("session").executionMode).toBe("sandbox");

		busy = false;
		await host.continue("session");

		expect(order).toEqual(["reconfigure:full-access", "continue"]);
		expect(host.getState("session").executionMode).toBe("full-access");
	});

	it("accepts a global update while some sessions are running", async () => {
		const busyBySession = new Map([
			["session-1", true],
			["session-2", false],
		]);
		const applied = new Map<string, SessionExecutionMode>();
		let nextSession = 0;
		const host = new RuntimeHost({
			getDefaultExecutionMode: () => "sandbox",
			sessionBackend: backend(() => {
				nextSession += 1;
				const sessionId = `session-${nextSession}`;
				return assembly(sessionId, {
					isBusy: () => busyBySession.get(sessionId) ?? false,
					reconfigure: async ({ mode }) => {
						applied.set(sessionId, mode);
					},
				});
			}),
		});
		await host.createSession({});
		await host.createSession({});

		await expect(host.setGlobalExecutionMode("full-access")).resolves.toBeUndefined();

		expect(applied.get("session-1")).toBeUndefined();
		expect(applied.get("session-2")).toBe("full-access");
		expect(host.getState("session-1").executionMode).toBe("sandbox");
		expect(host.getState("session-2").executionMode).toBe("full-access");

		busyBySession.set("session-1", false);
		await host.continue("session-1");
		expect(applied.get("session-1")).toBe("full-access");
	});
});

function backend(create: () => RuntimeHostSessionAssembly): RuntimeHostSessionBackend {
	return { createAssembly: async () => create() };
}

function assembly(
	sessionId: string,
	options: {
		readonly isBusy: () => boolean;
		readonly reconfigure: (options: {
			readonly mode: SessionExecutionMode;
			readonly sessionId: string;
		}) => Promise<void>;
		readonly continueTurn?: () => Promise<void>;
		readonly cwd?: string;
		readonly sessionPath?: string;
		readonly queueController?: RuntimeSessionQueueController;
		readonly subscribe?: (listener: (event: SessionEvent) => void) => void;
	},
): RuntimeHostSessionAssembly {
	return {
		lifecycle: {
			sessionId,
			sessionPath: options.sessionPath ?? `/tmp/${sessionId}.jsonl`,
			dispose: async () => {},
		},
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
		executionController: {
			isBusy: options.isBusy,
			reconfigure: options.reconfigure,
		},
		workspaceView: { readWorkingDirectory: () => options.cwd },
		configurationController: {
			setSteeringMode: () => {},
			setFollowUpMode: () => {},
		},
		queueController: options.queueController,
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
				continue: options.continueTurn ?? (async () => {}),
				retry: async () => {},
				abort: async () => {},
			},
			eventStream: {
				subscribe: (listener) => {
					options.subscribe?.(listener);
					return () => {};
				},
			},
			stateReader: {
				readState: () => ({
					thinkingLevel: "off",
					activeToolNames: [],
					isStreaming: options.isBusy(),
					messageCount: 0,
					contextPercent: 0,
					contextWindow: 0,
				}),
				readMessages: () => [],
			},
		},
	};
}
