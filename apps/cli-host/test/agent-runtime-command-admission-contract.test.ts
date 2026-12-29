import { readdir } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	type AgentRpcExecutable,
	type AgentRpcFixture,
	type AgentRpcProcess,
	acquireAgentRpcExecutable,
	createAgentRpcFixture,
	type RpcFrame,
	type StartAgentRpcOptions,
	startAgentRpc,
} from "./support/agent-rpc-test-process.js";
import { durableCli, prompt } from "./support/durable-cli.js";
import { startOpenAiResponsesTestServer, textResponseEvents } from "./support/openai-responses-test-server.js";

const COMMAND_ADMISSION_HOST_OPTIONS = {
	enableHostBridge: true,
	scenario: "im-claw",
} as const satisfies StartAgentRpcOptions;
let executable: AgentRpcExecutable;

beforeAll(async () => {
	executable = await acquireAgentRpcExecutable();
});

afterAll(async () => {
	await executable?.dispose();
});

describe("Agent Runtime RPC command admission contract", () => {
	it.each(["completed", "failed"])(
		"IM 同键 %s 重提与冷开只返回原终态，摘要冲突不重发",
		async (status) => {
			const { open, server } = await durableCli((_request, index) =>
				status === "failed" && index === 0
					? { kind: "http-error", status: 400, body: "synthetic rejection" }
					: { kind: "events", events: textResponseEvents("original reply") },
			);
			const first = await open([], { enableHostBridge: true });
			const send = async (rpc: AgentRpcProcess, id: string, message = "unique request") => {
				const mark = rpc.mark();
				expect(await rpc.request(id, "prompt", { message, messageId: "im-123" })).toMatchObject({ success: true });
				await rpc.waitFor((frame) => frame.type === "agent_end", mark, 5000);
				await rpc.request(`barrier-${id}`, "get_state");
				const frames = rpc.framesSince(mark);
				expect(frames.filter((frame) => frame.id === id)).toHaveLength(1);
				expect(frames.filter((frame) => frame.type === "agent_end")).toHaveLength(1);
				return frames;
			};
			const live = await send(first.rpc, "first");
			expect(live.find((frame) => frame.type === "agent_end")).not.toHaveProperty("replayed");
			const same = await send(first.rpc, "same");
			expect(server.requests).toHaveLength(1);
			await first.rpc.close();
			const restored = await open(["--session", first.path], { enableHostBridge: true });
			const again = await send(restored.rpc, "again");
			for (const frames of [same, again]) {
				expect(frames.filter((frame) => frame.type !== "response")).toMatchObject([
					{ type: "agent_end", messageId: "im-123", replayed: true, status },
				]);
				expect(JSON.stringify(frames)).not.toContain("original reply");
			}
			const denied = await send(restored.rpc, "conflict", "another prompt");
			expect(denied.find((frame) => frame.type === "agent_end")).toMatchObject({
				messageId: "im-123",
				rejected: true,
				status: "failed",
			});
			expect(denied.some((frame) => frame.type === "error")).toBe(true);
			expect(server.requests).toHaveLength(1);
			await prompt(restored.rpc, "independent");
			expect(server.requests).toHaveLength(2);
			expect(server.requests[1].rawBody).not.toContain("another prompt");
		},
		30000,
	);
	it("IM 在途同键共享终帧，明确取消后只重取取消回执", async () => {
		const { open, server } = await durableCli(() => ({
			kind: "hold",
			events: textResponseEvents("held").slice(0, 3),
		}));
		const { rpc, path } = await open([], { enableHostBridge: true });
		const input = { message: "hold", messageId: "cancelled-im" };
		expect(await rpc.request("first", "prompt", input)).toMatchObject({ success: true });
		await rpc.waitFor((frame) => frame.type === "message_update");
		expect(await rpc.request("duplicate", "prompt", input)).toMatchObject({ success: true });
		expect(await rpc.request("stop", "abort")).toMatchObject({ success: true });
		await server.waitForHeldRequestClosed();
		await rpc.waitFor((frame) => frame.type === "agent_end");
		await rpc.close();
		expect(rpc.frames.filter((frame) => frame.type === "agent_end")).toHaveLength(1);
		const reopened = await open(["--session", path], { enableHostBridge: true });
		await reopened.rpc.request("replay", "prompt", input);
		expect(await reopened.rpc.waitFor((frame) => frame.type === "agent_end")).toMatchObject({
			replayed: true,
			status: "cancelled",
			messageId: input.messageId,
		});
		await reopened.rpc.close();
		expect(reopened.rpc.frames.filter((frame) => frame.type !== "response")).toHaveLength(1);
		expect(server.requests).toHaveLength(1);
	}, 30000);
	it("settles an active Provider prompt before transport exit", async () => {
		const observation = await runHeldPromptThenClose();
		expect(observation).toEqual({
			exitCode: 0,
			providerRequestClosed: true,
			providerRequestCount: 1,
			promptResponseCount: 1,
			terminalOutcomeCount: 0,
			ownershipLockCount: 0,
		});
	}, 30_000);
	it.each([
		"new_session",
		"flush_memory",
		"get_commands",
		"get_fork_messages",
		"abort_retry",
		"abort_bash",
		"cycle_model",
		"compact",
	])(
		"拒绝未授权的 %s 不影响后续文本、取消与退出",
		async (type) => {
			const { open, server } = await durableCli();
			const { rpc, state, path } = await open([], { enableHostBridge: true });
			const mark = rpc.mark();
			rpc.send({ id: "unsupported", type });
			await prompt(rpc, "after-refusal");
			expect(await rpc.waitFor((frame) => frame.id === "unsupported", mark)).toMatchObject({
				command: type,
				success: false,
			});
			expect(rpc.framesSince(mark).filter((frame) => frame.id === "unsupported")).toHaveLength(1);
			expect(await rpc.request("status", "get_state")).toMatchObject({
				success: true,
				data: { sessionId: state.data?.sessionId, sessionFile: path, messageCount: 2, isStreaming: false },
			});
			expect(server.requests).toHaveLength(1);
			expect(await rpc.close()).toBe(0);
			const again = await open(["--session", path], { enableHostBridge: true });
			expect(again.state.data?.messageCount).toBe(2);
		},
		30000,
	);
});
interface PromptShutdownObservation {
	readonly exitCode: number;
	readonly providerRequestClosed: boolean;
	readonly providerRequestCount: number;
	readonly promptResponseCount: number;
	readonly terminalOutcomeCount: number;
	readonly ownershipLockCount: number;
}

async function runHeldPromptThenClose(): Promise<PromptShutdownObservation> {
	let fixture: AgentRpcFixture | undefined;
	let process: AgentRpcProcess | undefined;
	const server = await startOpenAiResponsesTestServer(() => ({
		kind: "hold",
		events: textResponseEvents("partial-before-prompt-close").slice(0, 3),
	}));
	try {
		fixture = await createAgentRpcFixture({ baseUrl: server.baseUrl });
		process = startAgentRpc(executable, fixture, COMMAND_ADMISSION_HOST_OPTIONS);
		await process.request("prompt-close-state", "get_state");

		const mark = process.mark();
		await process.request("prompt-close-held", "prompt", { message: "Hold before prompt close" });
		await process.waitFor((frame) => frame.type === "message_update", mark);
		const exitCode = await process.close();
		await server.waitForHeldRequestClosed(5_000);
		const frames = process.framesSince(mark);

		return {
			exitCode,
			providerRequestClosed: true,
			providerRequestCount: server.requests.length,
			promptResponseCount: frames.filter(
				(frame) => frame.type === "response" && frame.id === "prompt-close-held" && frame.command === "prompt",
			).length,
			terminalOutcomeCount: countPromptTerminalOutcomes(frames, "prompt-close-held"),
			ownershipLockCount: await countOwnershipLocks(fixture),
		};
	} finally {
		await process?.close();
		await fixture?.dispose();
		await server.dispose();
	}
}

function countPromptTerminalOutcomes(frames: readonly RpcFrame[], id: string): number {
	return frames.filter(
		(frame) =>
			frame.type === "agent_end" ||
			(frame.type === "response" && frame.id === id && frame.command === "prompt" && frame.success === false),
	).length;
}

async function countOwnershipLocks(fixture: AgentRpcFixture): Promise<number> {
	return (await readdir(fixture.conversationDir)).filter(
		(name) => name.endsWith(".lock") || name.endsWith(".owner.lock"),
	).length;
}
