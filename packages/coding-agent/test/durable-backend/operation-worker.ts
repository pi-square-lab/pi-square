import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createAssistantMessage, createAssistantMessageEventStream, Type } from "@pi-square/ai";
import { RuntimeHost } from "@pi-square/runtime-core";
import { createDurableIpc, createDurablePeer } from "@pi-square/runtime-node/durable";
import { createDurableSessionBackend } from "@pi-square/runtime-pi-durable";
import type { AgentPluginToolContribution } from "../../src/model-context/index.js";
import { model, operationProduct } from "./operation-product.js";

const [directory, scenario, path, family] = process.argv.slice(2);
const stage = scenario.replace(/^branch-/, "");
if (!process.send || !directory.startsWith(join(import.meta.dirname, ".operation-")))
	throw new Error("Expected isolated Worker");
const branchPath = join(directory, "child.branch");
let familyPath = path;
const child = family === "operation-branch";
const subject = "sandbox-agent";
const peer = createDurablePeer({
	role: "worker",
	peer: "host",
	subject,
	family,
	epoch: path ? 2 : 1,
	transport: createDurableIpc(process),
});
await peer.connect();
const file = join(directory, "contribution.json");
const installed: AgentPluginToolContribution | undefined = existsSync(file)
	? JSON.parse(readFileSync(file, "utf8"))
	: undefined;
const { runtime, product, plugin, managedPlugin, projected, effectStage, batch, name, parameters } = operationProduct(
	directory,
	family,
	stage,
	installed,
);
let interrupted = false;
let resubscribed: string | undefined;
const checkpoints = new Set<string>();
function checkpoint(phase: string) {
	checkpoints.add(phase);
	if (checkpoints.size === 3) process.exit(77);
}
const host = new RuntimeHost({
	sessionBackend: createDurableSessionBackend({
		directory,
		forks: {
			allocate(source) {
				familyPath = source.familyPath;
				return { sessionId: "operation-branch", path: branchPath };
			},
			resolve(id, candidate) {
				if (id !== "operation-branch" || candidate !== branchPath) return;
				return { familyId: "operation-family", familyPath };
			},
		},
		bind: async () => ({
			sessionId: family,
			agentId: "product",
			revision: "r1",
			cwd: directory,
			model: runtime,
			product: { acquire: product, restore: product },
			read: {
				name: "read",
				description: "Read",
				label: "Read",
				inputSchema: Type.Object({}),
				async execute() {
					throw new Error("Unexpected read");
				},
			},
			operations: effectStage
				? undefined
				: {
						subject,
						sessionId: family,
						tools: [
							{
								name,
								description: "Managed render",
								target: stage === "changed" ? "resource-v2" : "resource-v1",
								plugin: managedPlugin ? plugin : undefined,
								supportsParallelToolCalls: batch,
								parameters: projected ? Type.Object({}, { additionalProperties: true }) : parameters,
							},
						],
						async start(key, input) {
							if (stage === "before") process.exit(77);
							const result = await peer.request("operation.start", { ...key, input });
							if (stage === "batch" && key.callId === "issued") {
								checkpoint("issued");
								await new Promise<never>(() => {});
							}
							if (stage === "receipt" || stage === "continue") process.exit(77);
							if (stage === "lost") throw new Error("lost receipt");
							return result;
						},
						get: (key) => peer.request("operation.get", key),
						cancel: (key) => peer.request("operation.cancel", key),
						async wait(key) {
							if (stage === "batch") {
								checkpoint("waiting");
								await new Promise<never>(() => {});
							}
							if (stage === "batch-recover") return;
							if (stage === "parked") process.exit(77);
							if (stage !== "resume-parked" || resubscribed) throw new Error("Unexpected subscription");
							resubscribed = key.operationId;
						},
					},
			stream(_model, context) {
				appendFileSync(join(directory, "requests"), "request\n", { flush: true });
				const result = createAssistantMessageEventStream();
				const message = createAssistantMessage({ api: model.api, provider: model.provider, model: model.id });
				if (stage === "continue" && !interrupted) {
					interrupted = true;
					queueMicrotask(() => {
						void host.abort(family);
					});
					return result;
				}
				const last = context.messages.at(-1);
				if (installed && stage === "resume-parked") {
					const replies = context.messages.filter(
						(m) => m.role === "toolResult" && (m.toolCallId === "render-call" || m.toolName === name),
					);
					if (
						replies.length !== 1 ||
						replies[0] !== last ||
						last?.role !== "toolResult" ||
						last.toolCallId !== "render-call" ||
						last.toolName !== name ||
						!resubscribed ||
						!last.details ||
						typeof last.details !== "object" ||
						!("operationId" in last.details) ||
						last.details.operationId !== resubscribed ||
						last.isError ||
						last.content[0]?.type !== "text" ||
						!last.content[0].text.includes("Rendered Remotion composition")
					)
						throw new Error("Missing original render result");
				}
				if (stage === "parked") {
					const tools = context.tools?.map((tool) => tool.name) ?? [];
					if (last?.role === "user") {
						if (installed && !JSON.stringify(last.content).includes("[sample]"))
							throw new Error("Missing attachment view");
						if (tools.includes(name) || !tools.includes("tool_search")) throw new Error("Expected deferred tool");
						message.stopReason = "toolUse";
						message.content.push({
							type: "toolCall",
							name: "tool_search",
							id: "activate",
							arguments: { query: `select:${name}` },
						});
						result.push({ type: "done", reason: "toolUse", message });
						return result;
					}
					if (
						last?.role !== "toolResult" ||
						last.toolName !== "tool_search" ||
						last.isError ||
						!tools.includes(name)
					)
						throw new Error("Failed to disclose tool");
				}
				if (stage === "batch") {
					message.stopReason = "toolUse";
					for (const id of ["denied", "saved", "issued", "waiting"])
						message.content.push({ type: "toolCall", name, id, arguments: { item: id } });
					result.push({ type: "done", reason: "toolUse", message });
					return result;
				}
				if (stage === "projected" && last?.role === "user") {
					message.stopReason = "toolUse";
					for (const [id, args] of [
						["invalid", {}],
						["valid", { item: "valid" }],
					] as const)
						message.content.push({ type: "toolCall", name, id, arguments: args });
					result.push({ type: "done", reason: "toolUse", message });
					return result;
				}
				if (stage === "effects-recover" && context.tools?.some((t) => t.name === "render"))
					throw new Error("Lost committed plugin effect");
				const first = last?.role === "user" || stage === "parked";
				message.stopReason = first ? "toolUse" : "stop";
				message.content.push(
					first
						? {
								type: "toolCall",
								name,
								id: "render-call",
								arguments: installed
									? { compositionId: "Intro" }
									: { item: "sample", ...(stage === "tool-committed" && { quantity: "2" }) },
							}
						: { type: "text", text: "Final answer" },
				);
				result.push({ type: "done", reason: message.stopReason, message });
				return result;
			},
			async dispose() {},
		}),
	}),
});
try {
	const session = await host.createConversation({
		sessionId: family,
		cwd: directory,
		executionMode: "sandbox",
		sessionPath: child ? branchPath : path || undefined,
	});
	const input = {
		text: "render once",
		messageId: child ? "child-sample" : "sample",
		attachments: [{ kind: "file" as const, path: join(directory, "sample") }],
	};
	if (!path) appendFileSync(join(directory, "path"), session.sessionPath!, { flush: true });
	if (stage === "batch")
		session.subscribe((event) => {
			if (event.type === "tool.end" && event.toolCallId === "saved") checkpoint("saved");
		});
	if (stage === "projected")
		session.subscribe((event) => {
			if (event.type === "tool.end" && event.toolCallId === "valid") process.exit(77);
		});
	if (stage === "tool-committed" || stage === "effects" || stage === "multiline")
		session.subscribe((event) => {
			if (event.type === "conversation.message.appended" && event.message.role === "toolResult") process.exit(77);
		});
	if (
		installed &&
		path &&
		!session
			.readDocument()
			.entries.some((entry) => "attachments" in entry && entry.attachments?.[0]?.path === input.attachments[0].path)
	)
		throw new Error("Missing restored attachment");
	const result = await session.prompt(input);
	if (stage === "fork-seed") await host.forkSession(family, session.readDocument().entries[0].id);
	if (stage === "committed") process.exit(77);
	if (
		["recover", "resume-parked", "continue", "batch-recover", "effects-recover", "projected-recover"].includes(
			stage,
		) &&
		result?.status === "cancelled"
	)
		await host.continue(family);
	console.log(JSON.stringify({ status: result?.status, path: session.sessionPath, history: session.readHistory() }));
} catch (error) {
	console.log(JSON.stringify({ error: error instanceof Error ? error.message : "unknown" }));
	process.exitCode = 2;
} finally {
	await host.close();
	peer.close();
	if (process.connected) process.disconnect();
}
