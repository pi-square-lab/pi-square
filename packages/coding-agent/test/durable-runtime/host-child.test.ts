import { type Context, createAssistantMessageEventStream } from "@pi-square/ai";
import { type ManualChildRow, manualTeamTool } from "@pi-square/runtime-pi-durable";
import { expect, it, onTestFinished } from "vitest";
import { assistant, createBaselineSession } from "./baseline-session.js";

it.each([false, true])("子任务独立审批，不继承父权限，停止后重开不重派：批准=%s", async (approved) => {
	const frames: Context[] = [];
	const approvals: string[] = [];
	let rows: readonly ManualChildRow[] = [];
	let stop: ((ids: readonly string[]) => Promise<void>) | undefined;
	let cancelled = false;
	const run = await createBaselineSession({
		composition: { activation: { mode: "explicit", toolNames: [manualTeamTool.name, "read", "write"] } },
		session: { sessionRuntimeTools: [{ scopeUse: ["cli"], category: "core", tool: manualTeamTool }] },
		manualChildren: {
			revoked: new AbortController().signal,
			instructions: { reviewer: "Review", analyst: "Analyze", planner: "Plan" },
			async approve(request) {
				approvals.push(request.prompt);
				if (!approved) return;
				return (model, context, options) => {
					frames.push(context);
					const output = createAssistantMessageEventStream();
					options?.signal?.addEventListener(
						"abort",
						() => {
							cancelled = true;
							output.push({
								type: "error",
								reason: "aborted",
								error: { ...assistant([], "aborted"), model: model.id },
							});
						},
						{ once: true },
					);
					return output;
				};
			},
			changed(items, interrupt) {
				rows = items;
				stop = interrupt;
				return { source: "tool", type: "session.extension", extensionId: "test", event: "rows", payload: items };
			},
		},
		responses: [
			assistant(
				[
					{
						type: "toolCall",
						id: "dispatch",
						name: manualTeamTool.name,
						arguments: {
							action: "dispatch",
							tasks: [{ type: "reviewer", summary: "check", prompt: "check only" }],
						},
					},
				],
				"toolUse",
			),
			"complete",
		],
	});
	onTestFinished(() => run.close());
	const request = { text: "private parent request", messageId: "delegate-once" };
	await expect(run.session.prompt(request)).resolves.toMatchObject({ status: "completed" });
	expect(approvals).toEqual(["check only"]);
	if (approved) {
		await expect.poll(() => frames.length).toBe(1);
		expect(frames[0].tools ?? []).toEqual([]);
		expect(frames[0].messages).toMatchObject([{ role: "user", content: "check only" }]);
		expect(JSON.stringify(frames)).not.toContain(request.text);
		if (!stop || !rows[0]) throw new Error("Missing task receipt");
		await stop([rows[0].id]);
		await expect.poll(() => rows[0]?.status).toBe("interrupted");
		expect(cancelled).toBe(true);
	} else {
		expect(rows).toEqual([]);
		expect(JSON.stringify(run.calls[1].context.messages)).toContain("CHILD_DENIED");
	}
	const previous = rows;
	await run.reopen();
	await run.session.prompt(request);
	expect(rows).toEqual(previous);
	expect(run.calls).toHaveLength(2);
	expect(approvals).toEqual(["check only"]);
	expect(frames).toHaveLength(approved ? 1 : 0);
});

it("追加审批被拒绝时保留已完成结果，重开不会自动再派发", async () => {
	let rows: readonly ManualChildRow[] = [];
	let read: ((id: string) => Promise<string | undefined>) | undefined;
	const approvals: string[] = [];
	const call = (id: string, args: Record<string, unknown>) =>
		assistant([{ type: "toolCall", id, name: manualTeamTool.name, arguments: args }], "toolUse");
	const run = await createBaselineSession({
		composition: { activation: { mode: "explicit", toolNames: [manualTeamTool.name] } },
		session: { sessionRuntimeTools: [{ scopeUse: ["cli"], category: "core", tool: manualTeamTool }] },
		manualChildren: {
			instructions: { reviewer: "Review", analyst: "Analyze", planner: "Plan" },
			revoked: new AbortController().signal,
			async approve(request) {
				approvals.push(request.prompt);
				if (request.prior) return;
				return () => {
					const stream = createAssistantMessageEventStream();
					stream.push({
						type: "done",
						reason: "stop",
						message: assistant([{ type: "text", text: "original result" }]),
					});
					return stream;
				};
			},
			changed(items, _stop, result) {
				rows = items;
				read = result;
				return { source: "tool", type: "session.extension", extensionId: "test", event: "rows", payload: rows };
			},
		},
		responses: [
			call("first", { action: "dispatch", tasks: [{ type: "analyst", summary: "inspect", prompt: "inspect" }] }),
			"started",
			() => call("next", { action: "append", id: rows[0].id, prompt: "private follow-up" }),
			"refused",
		],
	});
	onTestFinished(() => run.close());
	await run.session.prompt("first");
	await expect.poll(() => rows[0]?.status).toBe("completed");
	const [original] = rows;
	const request = { text: "append", messageId: "second" };
	await run.session.prompt(request);
	expect(JSON.stringify(run.calls[3].context.messages)).toContain("CHILD_DENIED");
	await run.reopen();
	await run.session.prompt(request);
	expect(rows).toEqual([original]);
	expect(await read?.(original.id)).toBe("original result");
	expect(approvals).toEqual(["inspect", "private follow-up"]);
	expect(run.calls).toHaveLength(4);
});
