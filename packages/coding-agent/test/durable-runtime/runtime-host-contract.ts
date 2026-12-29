import type { AIErrorDetails, ToolCall } from "@pi-square/ai";
import { emptyHookDispatchOutcome } from "@pi-square/ecosystem-adapter/hooks";
import { Type } from "@sinclair/typebox";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { assistant, type BaselineOptions, type createBaselineSession } from "./baseline-session.js";
import { gate, parallelTools } from "./parallel-tools.js";

type Run = Awaited<ReturnType<typeof createBaselineSession>>;
const usage = { input: 13, output: 5, cacheRead: 3, cacheWrite: 1 };
const input = { text: "question", messageId: "request-1" };
const results = [
	{
		role: "toolResult",
		toolCallId: "first",
		toolName: "lookup",
		isError: false,
		content: [{ type: "text", text: "result:alpha" }],
	},
	{
		role: "toolResult",
		toolCallId: "second",
		toolName: "lookup",
		isError: false,
		content: [{ type: "text", text: "result:beta" }],
	},
];

function pluginTool(name: string) {
	return {
		name,
		id: name,
		pluginId: "test-plugin",
		handlerId: `${name}-handler`,
		description: "Record a value",
		parameters: Type.Object({ value: Type.String() }),
		scope_use: ["cli"],
	};
}

function call(name: string, id: string, args: ToolCall["arguments"]): ToolCall {
	return { type: "toolCall", id, name, arguments: args };
}

async function verify(run: Run, terminals: ("completed" | "cancelled" | "failed")[], requests: number) {
	const { events, session, sessionId } = run;
	const starts = events.filter((e) => e.type === "conversation.turn.started");
	const turnIds = starts.map((e) => e.turnId);
	expect(starts).toHaveLength(terminals.length);
	expect(new Set(turnIds).size).toBe(terminals.length);
	const turn = (id?: string) => `turn-${turnIds.indexOf(id ?? "") + 1}`;
	expect(
		events
			.filter(
				(e) =>
					e.type === "conversation.turn.completed" ||
					e.type === "conversation.turn.cancelled" ||
					e.type === "conversation.turn.failed",
			)
			.map((e) => [turn(e.turnId), e.type]),
	).toEqual(terminals.map((terminal, i) => [`turn-${i + 1}`, `conversation.turn.${terminal}`]));
	const appended = events.filter((e) => e.type === "conversation.message.appended");
	const doc = session.readDocument();
	const messages = doc.entries.filter((e) => e.type === "message");
	expect(messages).toMatchObject(appended.map((e) => ({ id: e.entryId, messageId: e.messageId, turnId: e.turnId })));
	expect(messages.map((e) => e.message)).toEqual(appended.map((e) => e.message));
	expect(messages[0]).toMatchObject({ messageId: input.messageId, parentId: null });
	const messageIds = appended.map((e) => e.messageId);
	expect(new Set(messageIds).size).toBe(messages.length);
	expect(new Set(messages.map((e) => e.id)).size).toBe(messages.length);
	for (const e of appended) {
		expect(e.messageId).toBeTruthy();
		expect(turnIds).toContain(e.turnId);
		if (e.message.role === "assistant") expect(e.message.usage).toMatchObject({ ...usage, totalTokens: 22 });
	}
	const history = session.readHistory();
	await run.reopen();
	expect(run.session.sessionId).toBe(sessionId);
	expect(run.session.readDocument().entries.filter((e) => e.type === "message")).toEqual(messages);
	expect(run.session.readHistory()).toEqual(history);
	expect(run.session.readState().isStreaming).toBe(false);
	expect(run.calls).toHaveLength(requests);
}

export function runtimeHostContract(label: string, open: typeof createBaselineSession) {
	describe(label, () => {
		beforeEach(() => {
			vi.useFakeTimers({ toFake: ["Date"] });
			vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
		});
		afterEach(() => {
			vi.useRealTimers();
		});
		async function start(options: BaselineOptions) {
			const run = await open(options);
			onTestFinished(() => run.close());
			return run;
		}

		it("问答：流、回执与磁盘指向同一回合和消息，不重发请求", async () => {
			const run = await start({ responses: ["answer"] });
			const outcome = await run.session.prompt(input);
			expect(outcome).toMatchObject({ status: "completed", sessionId: run.sessionId, turnId: expect.any(String) });
			expect(run.calls[0].context.messages).toMatchObject([{ role: "user", content: [{ text: input.text }] }]);
			expect(run.events.filter((e) => e.channel === "assistant")).toMatchObject(
				["start", "text_start", "text_delta", "text_end", "done"].map((type) => ({
					type,
					turnId: outcome.turnId,
					modelCallIndex: 0,
				})),
			);
			expect(run.events.filter((e) => e.type === "usage.update")).toMatchObject([usage]);
			expect(run.observations.map((o) => o.event.type)).toEqual([
				"agent.start",
				"turn.start",
				"message.start",
				"message.end",
				"message.start",
				"message.update",
				"message.update",
				"message.update",
				"message.end",
				"turn.end",
				"agent.end",
			]);
			const entries = run.session.readDocument().entries;
			expect(entries[1]).toMatchObject({
				parentId: entries[0].id,
				turnId: outcome.turnId,
				message: { role: "assistant", content: [{ text: "answer" }] },
			});
			expect(run.events.some((e) => e.type === "tool.start")).toBe(false);
			await verify(run, ["completed"], 1);
		});

		it("结构化模型失败：保留错误码及不可重试标识，隐藏供应商请求详情，不伪装成功", async () => {
			const failure: AIErrorDetails = {
				code: "AI_PERMISSION_DENIED",
				message: "access denied",
				requestId: "provider-request-1",
				statusCode: 403,
				retryable: false,
				phase: "response",
			};
			const run = await start({
				responses: [{ ...assistant([], "error"), errorMessage: failure.message, failure }],
			});
			const outcome = await run.session.prompt(input);
			const error = {
				code: failure.code,
				message: failure.code,
				origin: "provider",
				retryable: false,
			};
			expect(outcome).toMatchObject({ status: "failed", error });
			const safeFailure = { code: failure.code, message: failure.code, retryable: false };
			expect(JSON.stringify(run.events)).not.toContain(failure.requestId);
			expect(run.events.filter((e) => e.type === "error" && e.channel === "assistant")).toMatchObject([
				{ failure: safeFailure, turnId: outcome.turnId },
			]);
			expect(run.events.filter((e) => e.type === "conversation.turn.failed")).toMatchObject([
				{ error, turnId: outcome.turnId },
			]);
			expect(run.events.some((e) => e.type === "retry.start" || e.type === "done")).toBe(false);
			expect(run.session.readMessages()).toMatchObject([
				{ role: "user" },
				{ role: "assistant", stopReason: "error", failure: safeFailure },
			]);
			await verify(run, ["failed"], 1);
			expect(run.session.readMessages().at(-1)).toMatchObject({ role: "assistant", failure: safeFailure });
		});

		it.each([false, true])("并行工具逆序结束，消息按原顺序提交；插队后安全停止=%s", async (stop) => {
			const { slow, external, request, options } = parallelTools();
			const run = await start({ ...options, responses: stop ? [request] : [request, "answer"] });
			const fast = gate();
			run.session.subscribe((e) => {
				if (e.type === "tool.end" && e.toolCallId === "second") fast.release();
			});
			const running = run.session.prompt(input);
			let queued: string | undefined;
			try {
				await Promise.race([fast.ready, running]);
				expect(external).toEqual(["first:alpha", "second:beta"]);
				expect(run.events.filter((e) => e.type === "tool.end")).toMatchObject([
					{ toolCallId: "second", isError: false },
				]);
				expect(run.calls).toHaveLength(1);
				if (stop) {
					const { host, sessionId } = run;
					const active = host.getActiveTurnId(sessionId);
					if (!active) throw new Error("Expected an active turn");
					const receipt = await host.queuePromptIfRunning(sessionId, {
						text: "urgent",
						messageId: "urgent-id",
						streamingBehavior: "followUp",
					});
					if (receipt.status !== "queued" || !receipt.id) throw new Error("Missing queued message identity");
					queued = receipt.id;
					expect(await host.sendQueuedMessageNow(sessionId, queued)).toBe("promoted");
					expect(await host.requestStopAtCheckpointAsync(sessionId, active)).toBe("requested");
					expect(host.getQueueState(sessionId)).toMatchObject({
						paused: false,
						stopRequestedTurnId: active,
						entries: [{ id: queued, pendingAtCheckpoint: true, displayText: "urgent" }],
					});
				}
			} finally {
				slow.release();
			}
			const outcome = await running;
			expect(run.calls[0].signal?.aborted).toBe(true);
			expect(run.events.filter((e) => e.type === "model.request.started")).toMatchObject(
				(stop ? [0] : [0, 1]).map((modelCallIndex) => ({ modelCallIndex, turnId: outcome.turnId })),
			);
			expect(run.events.filter((e) => e.type === "usage.update")).toMatchObject(stop ? [usage] : [usage, usage]);
			expect(run.session.readMessages().map((m) => m.role)).toEqual([
				"user",
				"assistant",
				"toolResult",
				"toolResult",
				...(stop ? [] : ["assistant"]),
			]);
			expect(outcome.status).toBe(stop ? "cancelled" : "completed");
			expect(run.events.filter((e) => e.type === "tool.end").map((e) => e.toolCallId)).toEqual(["second", "first"]);
			expect(run.session.readMessages().filter((m) => m.role === "toolResult")).toMatchObject(results);
			if (!stop) expect(run.calls[1].context.messages.slice(-2)).toMatchObject(results);
			await verify(run, [stop ? "cancelled" : "completed"], stop ? 1 : 2);
			if (stop) {
				const restored = run.host.getQueueState(run.sessionId);
				expect(restored).toMatchObject({
					paused: true,
					entries: [{ id: queued, behavior: "followUp", displayText: "urgent" }],
				});
				expect(restored.stopRequestedTurnId).toBeUndefined();
				expect(restored.entries[0].pendingAtCheckpoint).toBeUndefined();
			}
			expect(external).toEqual(["first:alpha", "second:beta"]);
		});

		it("插件拒绝与参数校验：禁止项及无效输入不得抵达外部处理器", async () => {
			const invoked: string[] = [];
			const names = ["restricted", "permitted"];
			const run = await start({
				composition: { activation: { mode: "explicit", toolNames: names } },
				session: {
					agentPlugins: {
						toolContributions: names.map(pluginTool),
						toolPolicyContributions: [{ pluginId: "test-plugin", deny: ["restricted"] }],
					},
					invokePluginTool: async (invocation) => {
						invoked.push(invocation.trigger.toolCallId);
						return { effects: [], value: "recorded" };
					},
				},
				responses: [
					assistant(
						[
							call("restricted", "blocked", { value: "not allowed" }),
							call("permitted", "invalid", {}),
							call("permitted", "allowed", { value: "allowed" }),
						],
						"toolUse",
					),
					"handled",
				],
			});
			expect((await run.session.prompt(input)).status).toBe("completed");
			for (const { context } of run.calls) {
				const visible = context.tools?.map((tool) => tool.name);
				expect(visible).toContain("permitted");
				expect(visible).not.toContain("restricted");
			}
			const expected = [
				{
					toolCallId: "blocked",
					isError: true,
					content: [{ text: expect.stringContaining("Tool call blocked: tool_not_loaded") }],
				},
				{ toolCallId: "invalid", isError: true, content: [{ text: expect.stringContaining("value: missing") }] },
				{ toolCallId: "allowed", isError: false, details: { pluginId: "test-plugin", result: "recorded" } },
			];
			expect(run.session.readMessages().filter((m) => m.role === "toolResult")).toMatchObject(expected);
			expect(run.calls[1].context.messages.slice(-3)).toMatchObject(expected);
			await verify(run, ["completed"], 2);
			expect(invoked).toEqual(["allowed"]);
		});

		it("已披露的插件工具由 PreToolUse 按输入拒绝，只有后续获准的调用产生外部效果", async () => {
			const name = "record_value";
			const reason = "Recording private values is forbidden";
			const checks: string[] = [];
			const effects: { id: string; input: unknown }[] = [];
			const run = await start({
				composition: {
					activation: { mode: "explicit", toolNames: [name] },
					additionalHookAdapterFactories: [
						async () => ({
							id: "record-policy",
							supports: (event) => event.eventName === "PreToolUse" && event.tool.hostName === name,
							dispatch: async (event) => {
								const outcome = emptyHookDispatchOutcome();
								if (event.eventName !== "PreToolUse") return outcome;
								checks.push(event.toolUseId);
								const value = event.toolInput;
								return value !== null &&
									typeof value === "object" &&
									"value" in value &&
									value.value === "private"
									? { ...outcome, shouldBlock: true, blockReason: reason }
									: outcome;
							},
						}),
					],
				},
				session: {
					agentPlugins: { toolContributions: [pluginTool(name)] },
					invokePluginTool: async ({ trigger, input }) => {
						effects.push({ id: trigger.toolCallId, input });
						return { effects: [], value: "recorded" };
					},
				},
				responses: [
					assistant([call(name, "denied", { value: "private" })], "toolUse"),
					assistant([call(name, "approved", { value: "public" })], "toolUse"),
					"recorded public value",
				],
			});
			expect((await run.session.prompt(input)).status).toBe("completed");
			for (const { context } of run.calls) expect(context.tools?.map((tool) => tool.name)).toContain(name);
			const denied = {
				role: "toolResult",
				toolName: name,
				toolCallId: "denied",
				isError: true,
				content: [{ type: "text", text: "tool_failed" }],
			};
			const approved = {
				role: "toolResult",
				toolName: name,
				toolCallId: "approved",
				isError: false,
				details: { pluginId: "test-plugin", toolId: name, result: "recorded" },
			};
			expect(run.calls[1].context.messages.at(-1)).toMatchObject(denied);
			expect(run.calls[2].context.messages.at(-1)).toMatchObject(approved);
			expect(run.events.filter((event) => event.type === "tool.end")).toMatchObject([
				{ toolCallId: "denied", isError: true },
				{ toolCallId: "approved", isError: false },
			]);
			await verify(run, ["completed"], 3);
			expect(run.session.readMessages().filter((m) => m.role === "toolResult")).toMatchObject([denied, approved]);
			expect(checks).toEqual(["denied", "approved"]);
			expect(effects).toEqual([{ id: "approved", input: { value: "public" } }]);
		});

		it("压缩后编辑分支：摘要仍可用，旧回复不进入新请求，重开后可以切回", async () => {
			const summaries: string[] = [];
			const run = await start({
				responses: ["early answer", "recent answer", "old answer", "new answer"],
				composition: {
					resolveCompactionSettings: () => ({
						enabled: true,
						reserveTokens: 10,
						minFreePercent: 20,
						keepRecentTokens: 1,
					}),
					generateCompaction: async (preparation) => {
						summaries.push(preparation.firstKeptEntryId);
						return {
							summary: "saved summary",
							firstKeptEntryId: preparation.firstKeptEntryId,
							tokensBefore: preparation.tokensBefore,
						};
					},
				},
			});
			await run.session.prompt(input);
			await run.session.prompt({ text: "recent", messageId: "request-2" });
			const compacted = await run.session.compact();
			const boundary = run.session.readDocument().entries.find((e) => e.type === "compaction");
			expect(compacted).toMatchObject({
				summary: expect.stringContaining(`<summary>
saved summary
</summary>`),
				firstKeptEntryId: summaries[0],
				tokensBefore: 22,
			});
			expect(boundary).toMatchObject(compacted);
			await run.session.prompt({ text: "old request", messageId: "request-3" });
			const old = run.session
				.readDocument()
				.entries.find((e) => e.type === "message" && "messageId" in e && e.messageId === "request-3");
			if (!old) throw new Error("Missing old branch");
			expect(await run.session.navigateForEdit(old.id)).toMatchObject({ text: "old request", cancelled: false });
			await run.session.prompt({ text: "new request", messageId: "request-4" });
			expect(run.calls[3].context.messages).toMatchObject([
				{ content: [{ text: expect.stringContaining("saved summary") }] },
				{ role: "assistant", content: [{ text: "recent answer" }] },
				{ role: "user", content: [{ text: "new request" }] },
			]);
			expect(old.parentId).toBe(boundary?.id);
			expect(run.session.readDocument().entries).toContainEqual(
				expect.objectContaining({ messageId: "request-4", parentId: old.parentId }),
			);
			await verify(run, ["completed", "completed", "completed", "completed"], 4);
			expect(summaries).toHaveLength(1);
			await run.session.switchBranch(old.id);
			expect(run.session.readMessages().at(-1)).toMatchObject({ content: [{ text: "old answer" }] });
		});
	});
}
