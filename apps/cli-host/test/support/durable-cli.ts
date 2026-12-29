import { expect, onTestFinished } from "vitest";
import {
	type AgentRpcProcess,
	acquireAgentRpcExecutable,
	createAgentRpcFixture,
	readSessionFile,
	type StartAgentRpcOptions,
	startAgentRpc,
} from "./agent-rpc-test-process.js";
import { startOpenAiResponsesTestServer, textResponseEvents } from "./openai-responses-test-server.js";

/** 同一工作区反复关闭与重开真实制品，只替代外部模型服务。 */
export async function durableCli(
	handler: Parameters<typeof startOpenAiResponsesTestServer>[0] = (_request, index) => ({
		kind: "events",
		events: textResponseEvents(`answer-${index}`),
	}),
) {
	const children = new Set<AgentRpcProcess>();
	const executable = await acquireAgentRpcExecutable();
	const server = await startOpenAiResponsesTestServer(handler);
	onTestFinished(() => server.dispose());
	const fixture = await createAgentRpcFixture({ baseUrl: server.baseUrl });
	onTestFinished(async () => {
		try {
			await Promise.all([...children].map((child) => child.close()));
		} finally {
			await fixture.dispose();
		}
	});
	function start(extraArgs: string[] = [], options: StartAgentRpcOptions = {}) {
		const rpc = startAgentRpc(executable, fixture, { enableHostBridge: false, ...options, extraArgs });
		children.add(rpc);
		return rpc;
	}
	async function open(extraArgs: string[] = [], options: StartAgentRpcOptions = {}) {
		const rpc = start(extraArgs, options);
		const state = await rpc.request("initial", "get_state");
		expect(state).toMatchObject({ success: true });
		const path = readSessionFile(state);
		expect(path.endsWith("session.sqlite")).toBe(true);
		return { rpc, path, state };
	}
	return { fixture, server, start, open, entries: executable.path };
}

export async function prompt(rpc: AgentRpcProcess, message: string) {
	const mark = rpc.mark();
	expect(await rpc.request("turn", "prompt", { message })).toMatchObject({ success: true });
	await rpc.waitFor((frame) => frame.type === "agent_end", mark);
	const events = rpc.framesSince(mark);
	expect(events.filter((frame) => frame.type === "agent_end")).toHaveLength(1);
	return events;
}
