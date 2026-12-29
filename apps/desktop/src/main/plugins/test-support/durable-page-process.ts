import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { AgentPluginToolContribution } from "@pi-square/coding-agent/plugin-runtime";
import { RuntimeHost } from "@pi-square/runtime-core";
import { createDurableProcesses, operationDigest } from "@pi-square/runtime-node/durable";
import { expect } from "vitest";
import { bindDurablePageOperation } from "../../agent-runtime/durable-page-operation.js";
import { getDesktopSandboxAuthorizationBroker } from "../../conversations/sandbox-authorization-broker.js";
import { pluginAgentContributionService } from "../plugin-catalog.js";
import { renderer, source } from "./durable-plugin-bridge.js";

export async function verifyPageProcess(
	tool: AgentPluginToolContribution,
	mode:
		| "live"
		| "recover"
		| "resubscribe"
		| "deny"
		| "retire"
		| "reload"
		| "host-loss"
		| "failed"
		| "cancelled"
		| "revoke",
	submitted: Promise<void>,
	complete: () => void,
) {
	const root = resolve(import.meta.dirname, "../../../../../../packages/coding-agent/test/durable-backend");
	const cwd = await mkdtemp(join(root, ".page-"));
	const serialized = JSON.stringify(tool);
	const revision = operationDigest(JSON.parse(serialized));
	const scope = { family: "operation-family", agentId: "product", subject: "sandbox-agent", cwd, revision };
	const input = { compositionId: "Intro" };
	const target = join(cwd, "out", "Intro.mp4");
	const controller = new AbortController();
	const broker = getDesktopSandboxAuthorizationBroker();
	const prompts: string[] = [];
	const invocations: string[] = [];
	const dispatches: string[] = [];
	let parked!: (id: string) => void;
	const waiting = new Promise<string>((resolve) => {
		parked = resolve;
	});
	let finished!: () => void;
	const settled = new Promise<void>((resolve) => {
		finished = resolve;
	});
	const retire = broker.setInteractiveHandler(async (request) => {
		prompts.push(request.resolvedTarget);
		if (mode === "retire") retire();
		return mode === "deny" ? "deny" : "allow_once";
	});
	let group: ReturnType<typeof createDurableProcesses>;
	const unavailable: string[] = [];
	const bridge = bindDurablePageOperation({
		scope,
		signal: controller.signal,
		resolveScope: (family) => (family === scope.family ? scope : undefined),
		authorized: (key) =>
			key.target === `page:${revision}` &&
			key.digest === operationDigest(input) &&
			key.callId === "render-call" &&
			!pluginAgentContributionService.readHandlerInvocationRejection(
				"tool",
				tool.pluginId,
				tool.handlerId,
				tool.activationId,
			),
		describe: () => ({
			toolName: tool.name,
			capability: "file.write",
			target: "out/Intro.mp4",
			resolvedTarget: target,
			title: "Render Intro",
			message: "Write the isolated sample output",
		}),
		resolveApproval: (item, allowed, epoch, family) => group.resolveApproval(item, allowed, epoch, family),
		onUnavailable: () => unavailable.push("approval"),
		async invoke(key, signal) {
			invocations.push(key.operationId);
			try {
				const result = await source.invokeTool(
					{
						pluginId: tool.pluginId,
						toolId: tool.id,
						toolName: tool.name,
						activationId: tool.activationId,
						handlerId: tool.handlerId,
						input,
						session: { id: scope.family, cwd, scenario: "project" },
						model: { id: "offline", provider: "fake", api: "openai-responses", input: ["text"] },
						conversation: { messages: [], messageCount: 1 },
						runtime: { activeToolNames: [tool.name], availableToolNames: [tool.name], runIndex: 1 },
						trigger: { kind: "tool-call", toolCallId: key.callId, timestamp: 1 },
					},
					signal,
				);
				if (result.effects.length) throw new Error("Unexpected effects");
				const value = result.value;
				if (!value || typeof value !== "object" || !("ok" in value) || typeof value.ok !== "boolean")
					throw new Error("Invalid render result");
				if (!value.ok) return { status: "failed" };
				return { status: "succeeded", output: JSON.stringify(value) };
			} finally {
				finished();
			}
		},
	});
	const entry = { entry: join(root, "page-process.ts"), args: () => [cwd, revision] };
	group = createDurableProcesses({
		scope,
		host: entry,
		worker: entry,
		workerInput: async () => Buffer.from(serialized),
		interactions: {
			...bridge.handlers,
			"operation.present"(key, ctx) {
				dispatches.push(key.operationId);
				return bridge.handlers["operation.present"]!(key, ctx);
			},
			interaction({ interactionId, question }) {
				if (question === "parked") parked(interactionId);
				else if (question === "recorded") {
					// 只在首次落盘、尚未交给 Worker 时注入硬撤权；不删除物理收据。
					if (mode === "revoke" && !controller.signal.aborted) {
						controller.abort();
						group.current("worker")!.child.kill("SIGKILL");
					}
				} else throw new Error("Unexpected notification");
				return { interactionId, answer: "ack" };
			},
		},
	});
	let runtime = new RuntimeHost({ sessionBackend: group.backend });
	const config = { cwd, sessionId: scope.family, executionMode: "sandbox" as const };
	const sample = join(cwd, "sample");
	const prompt = { text: "render once", messageId: "sample", attachments: [{ kind: "file" as const, path: sample }] };
	const read = (file: string) => readFile(join(cwd, file), "utf8");
	try {
		await writeFile(sample, "Intro");
		await group.start();
		const host = group.current("host")!;
		const worker = group.current("worker")!;
		expect(new Set([host.child.pid, worker.child.pid, process.pid]).size).toBe(3);
		const session = await runtime.createConversation(config);
		const sessionPath = session.sessionPath!;
		const pending = session.prompt(prompt).then(
			(value) => value.status,
			() => "disconnected",
		);
		if (mode === "deny" || mode === "retire") {
			expect(await pending).toBe("completed");
			expect(JSON.stringify(session.readHistory().at(-1))).toContain("Not rendered");
			await session.prompt(prompt);
			expect(prompts).toEqual([target]);
			expect(invocations).toEqual([]);
			expect(dispatches).toEqual([]);
			expect(await read("requests")).toBe("user\ntoolResult\ntoolResult\n");
			return;
		}
		const [id] = await Promise.race([
			Promise.all([waiting, submitted]),
			pending.then(async (result) => {
				throw new Error(`Early ${result}: ${JSON.stringify(session.readHistory())}`);
			}),
		]);
		expect(invocations).toEqual([id]);
		expect(prompts).toEqual([target]);
		const failed = mode === "failed" || mode === "cancelled";
		const live = mode === "live" || failed;
		const reopen = () => runtime.createConversation({ ...config, sessionPath });
		async function finish() {
			const response = renderer.nextToolResponse();
			complete();
			await Promise.all([response, settled]);
		}
		if (!live) {
			const lost = mode === "host-loss" ? host : worker;
			if (mode === "revoke") await finish();
			else lost.child.kill("SIGKILL");
			await lost.exited;
			expect(await pending).toBe("disconnected");
			await runtime.close();
			await group.restart(mode === "host-loss" ? "host" : "worker");
			if (mode === "host-loss") expect(group.current("host")!.epoch).toBeGreaterThan(host.epoch);
			else expect(group.current("host")?.child.pid).toBe(host.child.pid);
			expect(group.current("worker")!.epoch).toBeGreaterThan(worker.epoch);
			runtime = new RuntimeHost({ sessionBackend: group.backend });
		}
		if (mode === "reload") {
			renderer.markLoading();
			renderer.markReady();
		}
		const resumed =
			mode === "resubscribe"
				? new Promise<string>((resolve) => {
						parked = resolve;
					})
				: undefined;
		const waitingSession = resumed && (await reopen());
		if (resumed) expect(await resumed).toBe(id);
		if (mode !== "revoke") await finish();
		const answer = failed ? "Not rendered" : "Final answer";
		if (live) {
			expect(await pending).toBe("completed");
			expect(JSON.stringify(session.readHistory().at(-1))).toContain(answer);
			await session.dispose();
		}
		if (mode === "host-loss") {
			const recovery = await reopen();
			expect(recovery.readHistory().at(-1)).toMatchObject({
				message: { role: "toolResult", toolCallId: "render-call", isError: true },
			});
			const epoch = group.current("worker")!.epoch;
			expect(await group.reconcile(epoch)).toEqual({ operationId: id, status: "unknown" });
			await expect(group.reconcile(epoch, { operationId: id, status: "succeeded" })).rejects.toThrow();
			await expect(recovery.prompt({ text: "next", messageId: "next" })).rejects.toThrow();
			expect(await read("requests")).toBe("user\ntoolResult\n");
		} else if (mode === "reload" || mode === "revoke") {
			for (let i = 0; i < 2; i++)
				await expect(reopen().then(() => "opened")).rejects.toMatchObject({ code: "failed", source: "worker" });
			expect(await read("requests")).toBe("user\ntoolResult\n");
		} else {
			const next = waitingSession ?? (await reopen());
			if (waitingSession)
				await expect
					.poll(() => next.readHistory().at(-1))
					.toMatchObject({
						message: { role: "toolResult", toolCallId: "render-call", isError: false },
					});
			if ((await next.prompt(prompt)).status === "cancelled") await runtime.continue(scope.family);
			expect(
				next.readDocument().entries.some((e) => "attachments" in e && e.attachments?.[0]?.path === sample),
			).toBe(true);
			expect(JSON.stringify(next.readHistory()).match(/"toolCallId":"render-call"/g)).toHaveLength(1);
			expect(JSON.stringify(next.readHistory().at(-1))).toContain(answer);
			await next.dispose();
			const again = await reopen();
			await again.prompt(prompt);
			expect(again.readHistory()).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						message: expect.objectContaining({ role: "toolResult", toolCallId: "render-call", isError: failed }),
					}),
				]),
			);
			expect(await read("requests")).toBe("user\ntoolResult\ntoolResult\n");
		}
		expect(dispatches).toEqual([id]);
		expect(invocations).toEqual([id]);
		expect(prompts).toEqual([target]);
		expect(unavailable).toEqual([]);
	} finally {
		complete();
		controller.abort();
		retire();
		bridge.dispose();
		try {
			await runtime.close();
		} finally {
			try {
				await group.close();
			} finally {
				await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
			}
		}
	}
}
