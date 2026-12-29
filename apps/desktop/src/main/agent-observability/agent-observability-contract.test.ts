import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { DesktopRuntimeHost } from "../agent-runtime/desktop-runtime-host.js";
import { entries, provider, type ToolCall } from "../agent-runtime/managed-model.fixture.js";
import { createManagedDesktopProject } from "../agent-runtime/managed-project.js";
import { getDesktopSandboxAuthorizationBroker } from "../conversations/sandbox-authorization-broker.js";
import { createDesktopAgentObservability } from "./composition.js";
import { LocalAgentObservationRepository } from "./local-observation-repository.js";

vi.mock("@pi-square/runtime-telemetry/langfuse", () => ({ createLangfuseRuntimeTracerFromEnv: () => undefined }));

async function fixture() {
	const sessionId = "observed-family";
	const tools = new Map<number, ToolCall>();
	const { model, held, failures, calls } = await provider(
		tools,
		new Map([[2, "private-answer"]]),
		"private-credential",
	);
	const root = await mkdtemp(join(import.meta.dirname, ".private-project-"));
	const cwd = join(root, "workspace");
	const directory = join(root, "sessions");
	const path = join(root, "agent-traces.json");
	const owner = createDesktopAgentObservability(root, { warn: vi.fn() });
	const runtimes: DesktopRuntimeHost[] = [];
	onTestFinished(async () => {
		for (const runtime of runtimes) await runtime.close();
		await owner.close();
		await rm(root, { recursive: true, force: true, maxRetries: 3 });
	});
	await mkdir(cwd);
	await mkdir(directory);
	await writeFile(join(cwd, "notes.txt"), "private-file-content");
	const lease = new AbortController();
	const config = { cwd, sessionDir: directory, executionMode: "sandbox" as const };
	async function open(sessionPath?: string) {
		const durable = createManagedDesktopProject({
			executionMode: "sandbox",
			entries,
			directory,
			scope: { cwd, family: sessionId, agentId: "coding-agent", subject: "private-subject", revision: "r1" },
			model,
			leases: new Map([[sessionId, lease.signal]]),
			resolveCredential: async () => "private-credential",
			useProxy: false,
			projectRead: { file: "notes.txt", provision: !sessionPath },
			readApproval: { title: "读取文件", message: "允许读取已绑定的项目文件？" },
		});
		const runtime = new DesktopRuntimeHost({
			durable,
			bindManagedSession: owner.bindManagedSession,
			decoratePromptRequest: async (_, request) => request,
		});
		runtimes.push(runtime);
		const session = await runtime.createConversation({
			...config,
			...(sessionPath ? { sessionPath } : { sessionId }),
		});
		return { runtime, session, revision: durable.resolveScope(sessionId)?.revision };
	}
	return { owner, sessionId, open, tools, calls, failures, held, lease, path };
}

it("受管执行按原会话、挂接代与轮次关联模型和工具，重开重提不重建追踪", async () => {
	const { owner, open, sessionId, tools, calls, path } = await fixture();
	tools.set(1, { name: "read_project_file", input: {} });
	onTestFinished(getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async () => "allow_once"));
	const { runtime, session, revision } = await open();
	const sessionPath = session.sessionPath!;
	const request = { messageId: "private-request", text: "private-user-input" };
	const outcome = await session.prompt(request);
	expect(outcome.status).toBe("completed");
	expect(calls[1]).toContain("private-file-content");
	const { records } = await owner.query({ sessionId, turnId: outcome.turnId });
	const root = records.find((record) => record.kind === "agent");
	expect(root).toMatchObject({
		context: {
			agentId: "coding-agent",
			instanceId: expect.any(String),
			revisionId: revision,
			sessionId,
			turnId: outcome.turnId,
		},
		state: "completed",
		metadata: { modelCalls: 2, toolCalls: 1 },
	});
	const children = records.filter((record) => record.parentSpanId === root?.id);
	expect(children).toHaveLength(3);
	expect(
		children.every(
			(record) => record.traceId === root?.traceId && record.context.instanceId === root?.context.instanceId,
		),
	).toBe(true);
	const models = children.filter((record) => record.kind === "generation");
	expect(new Set(models.map((record) => record.context.modelCallId)).size).toBe(2);
	for (const generation of models)
		expect(generation).toMatchObject({
			state: "completed",
			metadata: { model: "offline", provider: "local" },
			usage: { input: 8, output: 3 },
		});
	expect(children.find((record) => record.kind === "tool")).toMatchObject({
		state: "completed",
		context: { toolCallId: expect.stringMatching(/^[0-9a-f]{64}$/) },
		metadata: { toolName: "read_project_file", isError: false },
	});
	await runtime.close();
	const reopened = await open(sessionPath);
	expect((await reopened.session.prompt(request)).turnId).toBe(outcome.turnId);
	expect(calls).toHaveLength(2);
	const next = await reopened.session.prompt("private-follow-up");
	expect(next.status).toBe("completed");
	await reopened.runtime.close();
	await owner.close();
	const restored = new LocalAgentObservationRepository({ path });
	const roots = (await restored.query({ sessionId })).records.filter((record) => record.kind === "agent");
	expect(roots).toHaveLength(2);
	expect(new Set(roots.map((record) => record.context.instanceId)).size).toBe(2);
	expect(new Set(roots.map((record) => record.context.turnId))).toEqual(new Set([outcome.turnId, next.turnId]));
	expect(await readFile(path, "utf8")).not.toMatch(/private-|notes\.txt|127\.0\.0\.1|call_1|fc_1/);
}, 60000);

it("模型失败与连接撤权分别结算为错误与中断，不留下活动记录", async () => {
	const { owner, open, sessionId, failures, held, calls, lease } = await fixture();
	failures.add(1);
	held.add(2);
	const { session } = await open();
	const failed = await session.prompt("private-failed");
	expect(failed.status).toBe("failed");
	const failedPage = await owner.query({ sessionId, turnId: failed.turnId, errorsOnly: true });
	expect(failedPage.records.map(({ kind }) => kind).sort()).toEqual(["agent", "generation"]);
	expect(failedPage.records.every((record) => record.state === "error")).toBe(true);
	const pending = session.prompt("private-hold").then(
		() => "resolved",
		() => "rejected",
	);
	// Host 看到请求不代表另一路 Worker 观察帧已送达。先确认在途追踪，再断开授权。
	await expect
		.poll(async () =>
			(await owner.query({ sessionId })).records.some(
				(record) => record.kind === "generation" && record.state === "running",
			),
		)
		.toBe(true);
	await expect.poll(() => calls.length).toBe(2);
	lease.abort();
	expect(await pending).toBe("rejected");
	const { records } = await owner.query({ sessionId });
	expect(records.filter((record) => record.state === "running")).toHaveLength(0);
	expect(
		records
			.filter((record) => record.state === "interrupted")
			.map(({ kind }) => kind)
			.sort(),
	).toEqual(["agent", "generation"]);
	expect(JSON.stringify(records)).not.toContain("private-");
}, 60000);
