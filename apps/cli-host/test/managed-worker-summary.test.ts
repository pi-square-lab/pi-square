import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type Context,
	createAssistantMessage,
	createAssistantMessageEventStream,
	type StreamOptions,
} from "@pi-square/ai";
import { createDurableLoopback, createDurablePeer, hostModelHandlers } from "@pi-square/runtime-node/durable";
import { expect, it, onTestFinished } from "vitest";
import { createManagedWorker } from "../src/durable/managed-worker.js";
import {
	assertTextContext,
	contentTarget,
	readBatchMaterials,
	textModel,
	type textScope,
} from "../src/durable/text-binding.js";

const instructions = "Work with this project only.";
const summary =
	"The project uses the existing local service. Preserve all previous constraints and continue from the verified checkpoint.";
const records = [{ type: "note", content: "visible note", modelVisible: true, metadata: { private: "not for model" } }];
const model = textModel("offline", "controlled", 32000, 2048);

function answer(value: string, mode: "stop" | "toolUse" | "error" | "length" = "stop") {
	const output = createAssistantMessageEventStream();
	const message = createAssistantMessage(
		{ api: model.api, provider: model.provider, model: model.id },
		{ stopReason: mode },
	);
	message.content.push({ type: "thinking", thinking: "not public reasoning" }, { type: "text", text: value });
	if (mode === "toolUse") message.content.push({ type: "toolCall", name: "read", id: "invalid", arguments: {} });
	if (mode === "error")
		output.push({
			type: "error",
			reason: "error",
			error: message,
			failure: { code: "AI_CONTEXT_OVERFLOW", message: "overflow", retryable: false },
		});
	else output.push({ type: "done", reason: mode, message });
	return output;
}

async function open(
	respond: (context: Context, options?: StreamOptions) => ReturnType<typeof answer>,
	profile: "window" | "content" | "rpc" | "workspace" = "window",
) {
	const cwd = await mkdtemp(join(tmpdir(), "pi-square-worker-summary-"));
	onTestFinished(() => rm(cwd, { recursive: true, force: true }));
	const scope = { family: "one", subject: "subject", revision: "revision", agentId: "coding-agent", cwd };
	const binding: ReturnType<typeof textScope> = {
		scope,
		directory: join(cwd, "sessions"),
		model,
		readTargets: [],
		createTargets: [],
		batchDigest: undefined,
		instructionDigest: profile === "rpc" ? undefined : createHash("sha256").update(instructions).digest("hex"),
		...(profile !== "rpc" && { desktopText: true as const }),
		...(profile === "workspace" && { workspaceDigest: "a".repeat(64), families: [scope.family] }),
		...(profile === "content" && { contentTarget: contentTarget("1"), families: [scope.family] }),
		resolveScope: (family) => (family === scope.family ? scope : undefined),
	};
	const worker = createManagedWorker(
		binding,
		binding.instructionDigest ? readBatchMaterials(binding, Buffer.from(instructions)) : undefined,
	);
	const [a, b] = createDurableLoopback();
	const endpoint = { ...scope, epoch: 1 };
	const channel = createDurablePeer({
		...endpoint,
		role: "worker",
		peer: "host",
		transport: a,
		handlers: typeof worker.handlers === "function" ? worker.handlers(scope) : worker.handlers,
	});
	const frames: Context[] = [];
	const host = createDurablePeer({
		...endpoint,
		role: "host",
		peer: "worker",
		transport: b,
		handlers: hostModelHandlers(() => host, {
			model,
			authorized: () => true,
			resolveCredential: async () => "host-only",
			stream(_, context, options) {
				assertTextContext(context, binding);
				frames.push(context);
				return respond(context, options);
			},
		}),
	});
	onTestFinished(() => {
		channel.close();
		host.close();
	});
	await channel.connect();
	const backend = worker.createBackend(channel, () => {}, scope);
	async function connect(sessionPath?: string) {
		const assembly = await backend.createAssembly({
			sessionId: scope.family,
			cwd,
			sessionPath,
			executionMode: "sandbox",
			getSessionId: () => scope.family,
		});
		onTestFinished(() => assembly.lifecycle.dispose());
		if (!assembly.contextController) throw new Error("Missing context controller");
		return { ...assembly, contextController: assembly.contextController };
	}
	onTestFinished(async () => backend.dispose?.());
	return { session: await connect(), connect, frames, cwd };
}

it("项目文件附件保留原历史，模型只见项目相对引用，不产生读取效果", async () => {
	const { session, cwd, frames, connect } = await open(() => answer("ok"), "workspace");
	const prefix = cwd.replaceAll("\\", "/");
	const text = `use @${prefix}/notes/input.txt and @"${prefix}/notes/other file.txt"`;
	const attachments = ["input.txt", "other file.txt"].map((name) => ({
		kind: "file" as const,
		path: join(cwd, "notes", name),
	}));
	await expect(
		session.corePorts.turnControl.prompt({
			text,
			messageId: "first",
			attachments,
			streamingBehavior: "followUp",
		}),
	).resolves.toMatchObject({ status: "completed" });
	expect(session.conversationView?.readDocument().entries).toContainEqual(expect.objectContaining({ attachments }));
	expect(JSON.stringify(session.historyReader.readHistory())).toContain(prefix);
	const path = session.lifecycle.sessionPath;
	await session.lifecycle.dispose();
	const next = await connect(path);
	await next.corePorts.turnControl.prompt({ text: "next" });
	expect(frames).toHaveLength(2);
	for (const frame of frames) {
		expect(JSON.stringify(frame)).not.toContain(prefix);
		expect(JSON.stringify(frame)).toContain("@notes/input.txt");
		expect(JSON.stringify(frame)).toContain("notes/other file.txt");
	}
});

it("工作窗口使用原 Host 摘要临时材料并手动压缩，重开只恢复已提交的摘要", async () => {
	const dispatch: (StreamOptions | undefined)[] = [];
	const { session, frames, connect } = await open((context, options) => {
		dispatch.push(options);
		return JSON.stringify(context).includes("UNTRUSTED_SUMMARY_INPUT_JSON")
			? answer(`<analysis>draft</analysis><summary>${summary}</summary>`)
			: answer("reply");
	});
	await session.corePorts.turnControl.prompt({ text: "first project question" });
	await session.corePorts.turnControl.prompt({ text: "second project question" });
	const before = session.historyReader.readHistory();
	const result = await session.contextController.summarize({
		records,
		previousSummary: "older summary",
		customInstructions: "keep the scope",
	});
	expect(result.summary).toBe(summary);
	expect(result.tokensBefore).toBeGreaterThan(0);
	expect(session.historyReader.readHistory()).toEqual(before);
	const prompt = JSON.stringify(frames[2]);
	expect(prompt).toContain("visible note");
	expect(prompt).toContain("older summary");
	expect(prompt).toContain("keep the scope");
	expect(prompt).not.toContain("first project question");
	expect(prompt).not.toContain("not for model");
	const compacted = await session.contextController.compact({ customInstructions: "keep project paths" });
	expect(compacted.summary).toContain(summary);
	expect(JSON.stringify(frames[3])).toContain("first project question");
	expect(JSON.stringify(frames[3])).toContain("keep project paths");
	expect(JSON.stringify(frames[3])).not.toContain("not public reasoning");
	for (const index of [2, 3]) {
		expect(frames[index].systemPrompt).toBe(instructions);
		expect(frames[index].tools).toBeUndefined();
		expect(dispatch[index]).toMatchObject({ apiKey: "host-only", maxRetries: 0, cacheRetention: "none" });
		expect(dispatch[index]?.maxTokens).toBeLessThanOrEqual(model.maxTokens);
	}
	const path = session.lifecycle.sessionPath;
	await session.lifecycle.dispose();
	const reopened = await connect(path);
	expect(reopened.historyReader.readHistory().at(-1)).toMatchObject({
		type: "compaction",
		summary: compacted.summary,
	});
	await expect(reopened.corePorts.turnControl.prompt({ text: "next question" })).resolves.toMatchObject({
		status: "completed",
	});
	expect(JSON.stringify(frames[4])).toContain(summary);
	expect(JSON.stringify(frames[4])).not.toContain("visible note");
	expect(frames).toHaveLength(5);
});

it("拒绝隐藏和非文本材料，模型错误、空结果、截断和工具回复均不重发", async () => {
	const replies = [answer(""), answer(summary, "error"), answer(summary, "length"), answer(summary, "toolUse")];
	const { session, frames } = await open(() => replies.shift() ?? answer("unexpected"));
	await expect(
		session.contextController.summarize({ records: [{ ...records[0], modelVisible: false }] }),
	).rejects.toThrow();
	await expect(
		session.contextController.summarize({
			records: [{ ...records[0], content: [{ type: "image", data: "AA==", mimeType: "image/png" }] }],
		}),
	).rejects.toThrow();
	expect(frames).toHaveLength(0);
	for (let i = 1; i <= 4; i++) {
		await expect(session.contextController.summarize({ records })).rejects.toThrow();
		expect(frames).toHaveLength(i);
	}
	expect(session.historyReader.readHistory()).toEqual([]);
});

it("请求取消后 Host 终止静默流，不入历史，下一轮可继续发送", async () => {
	const controller = new AbortController();
	let start!: () => void, stopped!: () => void;
	const started = new Promise<void>((resolve) => {
		start = resolve;
	});
	const cancelled = new Promise<void>((resolve) => {
		stopped = resolve;
	});
	const { session, frames } = await open((_, options) => {
		if (controller.signal.aborted) return answer("continued");
		options?.signal?.addEventListener("abort", stopped, { once: true });
		start();
		return createAssistantMessageEventStream();
	});
	const pending = session.contextController.summarize({ records, signal: controller.signal });
	await started;
	controller.abort();
	await expect(pending).rejects.toThrow();
	await cancelled;
	expect(session.contextController.readState().isCompacting).toBe(false);
	await expect(session.corePorts.turnControl.prompt({ text: "next" })).resolves.toMatchObject({ status: "completed" });
	expect(frames).toHaveLength(2);
	expect(JSON.stringify(frames[1])).not.toContain("visible note");
});

it.each(["rpc", "content"] as const)("%s 不得借用普通工作窗口的摘要授权", async (profile) => {
	const { session, frames } = await open(() => answer("unexpected"), profile);
	await expect(session.contextController.summarize({ records })).rejects.toThrow();
	await expect(session.contextController.compact()).rejects.toThrow();
	expect(frames).toEqual([]);
});
