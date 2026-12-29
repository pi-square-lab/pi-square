import { AsyncLocalStorage } from "node:async_hooks";
import { join } from "node:path";
import { CODING_AGENT_KNOWLEDGE_TEXT_GUIDE, createKnowledgeProcessingTools } from "@pi-square/coding-agent/composition";
import type { RuntimeToolDefinition } from "@pi-square/runtime-core/kernel";
import { ReadToolInputSchema } from "@pi-square/runtime-node/coding";
import {
	createOperationHost,
	type DurablePeer,
	type DurableProcessScope,
	type HostConnection,
	type OperationIdentity,
} from "@pi-square/runtime-node/durable";
import { createNodeKnowledgeRound, NodeKnowledgeWriteRejected } from "@pi-square/runtime-node/host";
import { z } from "zod";
import { type KnowledgePlan, knowledgeTarget, knowledgeVersion } from "./knowledge-plan.js";
import type { managedTurn } from "./managed-turn.js";
import type { projectTools, textScope } from "./text-binding.js";

const readInput = z.strictObject({
	path: z.string().min(1),
	description: z.string().max(100).optional(),
	offset: z.number().int().positive().optional(),
	limit: z.number().int().positive().optional(),
});
const readName = "kb_read_source";

/** read 是 Pi 后端保留端口；知识读取也必须走原 Operation，而不是 Worker 本地文件系统。 */
export function knowledgeTools(revision: string): ReturnType<typeof projectTools> {
	const definitions = new Map(createKnowledgeProcessingTools([], undefined));
	const { path, description, offset, limit } = ReadToolInputSchema.properties;
	definitions.set(readName, {
		name: readName,
		label: readName,
		description:
			"Read only a listed source text file using its exact absolute path. Use offset and limit for long files.",
		inputSchema: {
			type: "object",
			properties: { path, description, offset, limit },
			required: ["path"],
			additionalProperties: false,
		},
		async execute() {
			throw new Error("Direct source read unavailable");
		},
	});
	return new Map(
		[...definitions].map(([name, definition]) => [
			name,
			{
				target: knowledgeTarget(revision, name),
				definition,
				accepts(input: unknown) {
					return accepts(definition, input);
				},
			},
		]),
	);
}

function accepts(tool: RuntimeToolDefinition, input: unknown): input is Record<string, unknown> {
	if (!input || typeof input !== "object" || Array.isArray(input)) return false;
	if (tool.name === readName) return readInput.safeParse(input).success;
	try {
		return !!tool.validateInput?.(Object.fromEntries(Object.entries(input)));
	} catch {
		return false;
	}
}

export async function managedKnowledge(binding: ReturnType<typeof textScope>, plan: KnowledgePlan) {
	const { directory, scope } = binding;
	if (
		binding.knowledgeDigest !== knowledgeVersion(plan, CODING_AGENT_KNOWLEDGE_TEXT_GUIDE) ||
		join(plan.root, "processing_records") !== scope.cwd ||
		plan.batches.some((b) => !binding.resolveScope(b.family))
	)
		throw new Error("Invalid knowledge round");
	const round = await createNodeKnowledgeRound(plan.root);
	const catalog = knowledgeTools(scope.revision);
	const byTarget = new Map([...catalog.values()].map((entry) => [entry.target, entry.definition]));
	const remaining = new Map(plan.batches.map((b) => [b.family, b]));
	return (
		epoch: number,
		control: DurablePeer,
		session: DurableProcessScope,
		turn: ReturnType<typeof managedTurn>,
	): HostConnection => {
		const batch = remaining.get(session.family);
		if (!batch) throw new Error("Knowledge batch already issued");
		remaining.delete(session.family);
		const sources = batch.sources.map((item) => ({ ...item, path: join(plan.root, "raws", item.source_path) }));
		const todos = sources.map((item) =>
			item.id ? `更新 wiki 页（id=${item.id}）：${item.path}` : `新建 wiki 页：${item.path}`,
		);
		const read = new Set<string>();
		const written = new Set<string>();
		const invocation = new AsyncLocalStorage<{ signal: AbortSignal; dispatched: boolean }>();
		const tools = createKnowledgeProcessingTools(todos, {
			query: round.query,
			write: {
				resolveAbsolutePath: round.resolveAbsolutePath,
				async write(page, now) {
					const current = invocation.getStore();
					const source = sources.find((item) => item.source_path === page.source_path);
					if (!current || !source || !read.has(source.path) || written.has(source.path))
						throw new Error("Unbound knowledge source");
					written.add(source.path);
					current.dispatched = true;
					try {
						return await round.write(source, page, now, current.signal);
					} catch (error) {
						if (error instanceof NodeKnowledgeWriteRejected) {
							written.delete(source.path);
							current.dispatched = false;
						}
						throw error;
					}
				},
			},
		});
		const active = new Set<Promise<unknown>>();
		let claimed: string | undefined;
		const operations = createOperationHost({
			...session,
			directory,
			epoch,
			provision: session.family === scope.family,
			currentEpoch: () => epoch,
			signal: control.signal,
			authorize: (key) => byTarget.has(key.target),
			async approve(key, input) {
				return !!claimed && accepts(byTarget.get(key.target)!, input) && (await turn.capture()?.(key)) === true;
			},
			async execute(key, input, signal) {
				const definition = byTarget.get(key.target)!;
				const state = { signal, dispatched: false };
				try {
					if (!claimed || !accepts(definition, input) || !(await turn.capture()?.(key)))
						return { status: "failed" };
					signal.throwIfAborted();
					const request = { sessionId: session.family, turnId: claimed, toolCallId: key.callId, signal };
					const source =
						definition.name === readName ? sources.find((item) => item.path === input.path) : undefined;
					if (definition.name === readName && !source) return { status: "failed" };
					const result = source
						? await round.read(source, { ...request, input: readInput.parse(input) })
						: await invocation.run(state, () => tools.get(definition.name)!.execute({ ...request, input }));
					const block = result.content[0];
					if (
						result.isError ||
						result.content.length !== 1 ||
						block?.type !== "text" ||
						Buffer.byteLength(block.text) > 16384
					)
						return { status: state.dispatched ? "unknown" : "failed" };
					if (source) read.add(source.path);
					return block.text;
				} catch (error) {
					if (state.dispatched) throw error;
					return { status: signal.aborted ? "cancelled" : "failed" };
				}
			},
		});
		return {
			handlers: {
				async "turn.claim"(claim, context) {
					if (claimed || claim.messageId !== batch.family || claim.digest !== batch.promptDigest)
						return { accepted: false };
					const result = await turn.handlers["turn.claim"]!(claim, context);
					if (result.accepted) claimed = claim.turnId;
					return result;
				},
				"turn.release": turn.handlers["turn.release"],
				async "operation.start"({ input, ...key }) {
					const task = operations.start(key, input);
					active.add(task);
					try {
						return await task;
					} finally {
						active.delete(task);
					}
				},
				"operation.get": (key, context) => operations.get(key, context.signal),
				"operation.cancel": (key: OperationIdentity) => operations.cancel(key),
			},
			async close() {
				operations.close();
				await Promise.allSettled(active);
			},
		};
	};
}
