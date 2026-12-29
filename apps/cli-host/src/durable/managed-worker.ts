import { join } from "node:path";
import type { StreamFunction } from "@pi-square/ai";
import { CODING_AGENT_KNOWLEDGE_TEXT_GUIDE } from "@pi-square/coding-agent/composition";
import { CodingAgentPromptRequestAdapter, createTurnToolDisclosure } from "@pi-square/coding-agent/model-context";
import { projectControlContract } from "@pi-square/coding-agent/session-extensions";
import { type PromptResourceRef, RuntimeModel } from "@pi-square/runtime-core";
import { PassthroughContextStrategy, type RuntimeInputRequestPreparer } from "@pi-square/runtime-core/kernel";
import {
	type DurablePeer,
	type DurableReply,
	operationDigest,
	readDurableWorkerInput,
	serveDurableWorker,
	waitForDurablePageOperation,
	workerModelStream,
} from "@pi-square/runtime-node/durable";
import {
	createDurableSessionBackend,
	type DurableOperations,
	type DurableProductLease,
} from "@pi-square/runtime-pi-durable";
import { z } from "zod";
import { knowledgeTools } from "./managed-knowledge.js";
import { managedScope } from "./managed-scope.js";
import { mcpDefinition } from "./mcp-binding.js";
import { projectImages } from "./project-attachments.js";
import { projectForkDirectory } from "./project-forks.js";
import { replayableThought, replayableToolSignature } from "./project-reasoning.js";
import { type ProjectToolSurface, pluginOperationWindow } from "./project-tool-surface.js";
import { projectWorker } from "./project-worker.js";
import {
	assertTextContext,
	automationIdentity,
	interactiveSkillInput,
	permitsManualChildren,
	projectMode,
	projectTools,
	readBatchMaterials,
	skillSnapshotId,
	textScope,
} from "./text-binding.js";
import { backgroundCommandTool } from "./workspace-tools.js";

export function run() {
	const binding = managedScope("worker");
	serve({ ...binding, directory: join(binding.scope.cwd, "sessions") });
}

export async function runText() {
	const binding = textScope("worker");
	if (!binding.instructionDigest) return serve(binding);
	const bytes = await readDurableWorkerInput();
	try {
		serve(binding, readBatchMaterials(binding, bytes));
	} finally {
		bytes.fill(0);
	}
}

type SkillMaterial = { name: string; injection: string; submit?: string; activate?: string[] };

function matchesSkill(ref: PromptResourceRef | undefined, skill?: SkillMaterial) {
	return !!skill && ref?.kind === "skill" && ref.name === skill.name && Object.keys(ref).length === 2;
}

function skillPreparer(skill: SkillMaterial) {
	return new CodingAgentPromptRequestAdapter({
		resolvePromptResource(text, promptRef) {
			if (!matchesSkill(promptRef, skill)) throw new Error("Unbound Skill reference");
			return { text, promptRef, skillInjection: skill.injection };
		},
	});
}

function interactivePreparer(material: SkillMaterial, host: DurablePeer): RuntimeInputRequestPreparer {
	const adapter = skillPreparer(material);
	const { submit } = material;
	if (!submit) return adapter;
	return {
		async prepare(request, context) {
			const { signal, turnId } = context;
			const { text, messageId } = interactiveSkillInput.parse(request.payload);
			if (!messageId || request.messageId !== messageId || context.queueing) throw new Error("Invalid Hook input");
			const identity = { turnId, messageId, submit };
			const cancel = () => {
				void host.request("turn.cancelHook", identity).catch(() => host.close());
			};
			signal.throwIfAborted();
			signal.addEventListener("abort", cancel, { once: true });
			try {
				const { contexts } = await host.request(
					"turn.hook",
					{ ...identity, prompt: text },
					{ deadline: Date.now() + 35000 },
				);
				signal.throwIfAborted();
				const prepared = await adapter.prepare(request, context);
				if (prepared.action !== "continue") throw new Error("Unconfirmed Hook input");
				return {
					action: "continue",
					input: {
						...prepared.input,
						context: [
							...contexts.map((content) => ({
								type: "ecosystem_hook_context",
								content,
								modelVisible: true,
								display: false,
							})),
							...(prepared.input.context ?? []),
						],
					},
				};
			} finally {
				signal.removeEventListener("abort", cancel);
			}
		},
	};
}

const pluginResult = z.strictObject({
	version: z.literal(1),
	text: z.string(),
	cards: z
		.array(
			z.strictObject({
				type: z.string().min(1),
				key: z.string().optional(),
				payload: z.json().optional(),
				title: z.string().optional(),
				icon: z.string().optional(),
			}),
		)
		.optional(),
});

type ManagedBinding = (ReturnType<typeof managedScope> & { directory: string }) | ReturnType<typeof textScope>;

function serve(binding: ManagedBinding, batch?: ReturnType<typeof readBatchMaterials>) {
	serveDurableWorker(binding.scope, createManagedWorker(binding, batch));
}

export function createManagedWorker(
	binding: ManagedBinding,
	batch?: ReturnType<typeof readBatchMaterials>,
): Parameters<typeof serveDurableWorker>[1] {
	const { model, directory } = binding;
	const transport = workerModelStream();
	const text = "readTargets" in binding ? binding : undefined;
	const resolveScope = text?.resolveScope;
	const knowledge = !!text?.knowledgeDigest;
	const tools = knowledge ? knowledgeTools(binding.scope.revision) : projectTools(text);
	if (batch?.mcp) {
		const entry = mcpDefinition(batch.mcp);
		tools.set(entry.definition.name, entry);
	}
	const definitions = new Map([...tools].map(([name, entry]) => [name, entry.definition]));
	const progressive = !!text?.progressiveTools;
	const instructions = knowledge ? CODING_AGENT_KNOWLEDGE_TEXT_GUIDE : batch?.instructions;
	const skill = batch?.skill;
	const inputRequestPreparer = skill && skillPreparer(skill);
	const interactive = text && !batch;
	const manual = permitsManualChildren(batch);
	return {
		resolveScope,
		sessionExtensions: ({ family }) => {
			const project = projectMode(text, family);
			return text?.productDigest && project?.historyTree
				? projectControlContract(manual, project.planMode)
				: undefined;
		},
		handlers: transport.handlers,
		createBackend(host, attachControl, scope) {
			const stream = transport.bind(host);
			const project = projectMode(text, scope.family);
			const images =
				project?.historyTree && batch && "imageCacheRoot" in batch && batch.imageCacheRoot
					? projectImages(batch.imageCacheRoot, scope.family, text?.storageFamily?.(scope.family))
					: undefined;
			let surface: ProjectToolSurface | undefined;
			let pluginFrame: DurableReply<"tools.frame"> | undefined;
			// 窗口还会把文件标签写进正文。每次发往 Host 时投影，覆盖冷重开后从 Pi 还原的旧消息。
			const root = `${scope.cwd.replaceAll("\\", "/").replace(/\/$/, "")}/`;
			const relativeTokens = (text: string) => text.replaceAll(`@${root}`, "@").replaceAll(`@"${root}`, '@"');
			const dispatch: StreamFunction = (actual, context, options) => {
				const selected = [model, ...(text?.additionalModels ?? [])].find(
					(m) => m.id === actual.id && m.provider === actual.provider,
				);
				if (!selected) throw new Error("Unbound managed model");
				// 在通用消息转换前剥离跨模型和非工具轮的推理块，原始 Entry 不变。
				const frame = {
					...context,
					messages: context.messages.map((message) => {
						if (message.role === "assistant")
							return {
								...message,
								content: message.content
									.filter((part) => part.type !== "thinking" || replayableThought(selected, message, part))
									.map((part) => {
										if (
											part.type !== "toolCall" ||
											part.thoughtSignature === undefined ||
											replayableToolSignature(selected, message, part.id, part.thoughtSignature)
										)
											return part;
										const { thoughtSignature: _private, ...visible } = part;
										return visible;
									}),
							};
						if (message.role === "toolResult" && text?.dynamic === "plugin") {
							const { details: _display, ...visible } = message;
							return visible;
						}
						if (message.role !== "user") return message;
						const user = images ? images.project(message) : message;
						if (!text?.workspaceDigest) return user;
						const content =
							typeof user.content === "string"
								? relativeTokens(user.content)
								: user.content.map((part) =>
										part.type === "text" ? { ...part, text: relativeTokens(part.text) } : part,
									);
						return { ...message, content };
					}),
				};
				assertTextContext(
					frame,
					text,
					CODING_AGENT_KNOWLEDGE_TEXT_GUIDE,
					surface,
					scope.family,
					batch,
					selected,
					pluginFrame,
				);
				if (!resolveScope && context.messages.length !== 1) throw new Error("Unexpected managed context");
				return stream(selected, frame, {
					signal: options?.signal,
					maxTokens: selected.maxTokens,
					...(options &&
						"reasoning" in options &&
						typeof options.reasoning === "string" && { reasoning: options.reasoning }),
					cacheRetention: "none",
				});
			};
			// 队列事件与草稿回执限 4 MiB，保留信封、控制项及投影开销。
			const maxQueueBytes = 3 * 1024 * 1024;
			const receipt = (result: DurableReply<"operation.start">) => {
				if (
					!text?.productDigest ||
					!project?.historyTree ||
					text.dynamic !== "plugin" ||
					result.status !== "succeeded"
				)
					return result;
				if (!result.output || Buffer.byteLength(result.output) > 16384) throw new Error("Invalid plugin result");
				const { text: output, cards } = pluginResult.parse(JSON.parse(result.output));
				return { ...result, output, ...(cards?.length && { display: { cards } }) };
			};
			const operations: DurableOperations | undefined =
				tools.size || text?.dynamic
					? {
							subject: scope.subject,
							sessionId: scope.family,
							tools: [...tools.values()].map(({ target, definition }) => ({
								name: definition.name,
								target,
								description: definition.description,
								parameters: definition.inputSchema,
								stopTurnOnCancel: !!text?.imTarget || text?.fileHookTool === definition.name,
								...(text?.workspaceDigest &&
									definition.name !== backgroundCommandTool && { reconcileOnAbort: true as const }),
								...(text?.workspaceBackground &&
									definition.name === backgroundCommandTool && { acceptanceOnly: true as const }),
							})),
							start: (key, input) =>
								host
									.request(
										"operation.start",
										{ ...key, input },
										{
											deadline: Date.now() + (text?.dynamic === "plugin" ? pluginOperationWindow : 180_000),
										},
									)
									.then(receipt),
							get: (key) => host.request("operation.get", key).then(receipt),
							isSettled: text?.workspaceBackground
								? async ({ operationId, taskId, callId, digest, target }) =>
										target === tools.get(backgroundCommandTool)?.target &&
										(await host.request("command.settled", { operationId, taskId, callId, digest })).accepted
								: undefined,
							cancel: (key) => host.request("operation.cancel", key),
							wait:
								text?.contentTarget || text?.remoteTarget
									? (key, signal) => waitForDurablePageOperation(host, key, signal)
									: undefined,
						}
					: undefined;
			if (text?.desktopText && instructions)
				return projectWorker(scope, host, {
					forks:
						text.storageFamily && project?.historyTree
							? projectForkDirectory(directory, scope, text.codingDigest)
							: undefined,
					parent: text.storageFamily?.(scope.family) ?? scope.family,
					directory,
					model,
					agentMode: project?.mode ?? "work",
					historyTree: project?.historyTree,
					autoCompaction: project?.historyTree && text.autoCompaction,
					planMode: !!text.productDigest && !!project?.planMode,
					childStream: manual && project?.historyTree ? (ticket) => transport.bind(host, ticket) : undefined,
					productContext:
						project?.historyTree && batch && "productContext" in batch ? batch.productContext : undefined,
					instructions:
						project?.mode === "coding" && batch && "codingInstructions" in batch
							? batch.codingInstructions
							: instructions,
					dispatch,
					attachControl,
					maxQueueBytes,
					tools,
					workspace: !!text.workspaceDigest,
					images,
					additionalModels: text.additionalModels,
					dynamic: text.dynamic ? true : undefined,
					registerTools: (current, frame) => {
						surface = current;
						pluginFrame = frame;
					},
					operations,
				});
			const runtime = new RuntimeModel({
				initialModel: model,
				initialThinkingLevel: model.defaultReasoningLevel ?? "off",
				// 仅满足 Backend 的不透明绑定合同，Host 按原租约独立检查授权并解析密钥。
				credentials: { resolve: async () => scope.subject, refreshAuth: async () => undefined },
				catalog: {
					refresh() {},
					listAvailable: () => [model],
					find: (provider, id) => (provider === model.provider && id === model.id ? model : undefined),
				},
			});
			async function lease(
				turn?: { turnId: string; unattended: { messageId: string; digest: string } } | { skill: SkillMaterial },
			): Promise<DurableProductLease> {
				const modelBinding = await runtime.bind();
				const material = turn && "skill" in turn ? turn.skill : undefined;
				if (material && progressive !== (material.activate !== undefined))
					throw new Error("Skill tool policy mismatch");
				const disclosure = progressive ? createTurnToolDisclosure(definitions, material?.activate) : undefined;
				const claim =
					turn && "unattended" in turn
						? {
								turnId: turn.turnId,
								messageId: turn.unattended.messageId,
								digest: turn.unattended.digest,
								revision: scope.revision,
							}
						: undefined;
				if (claim && !(await host.request("turn.claim", claim)).accepted) throw new Error("Turn not authorized");
				return {
					modelBinding,
					isolateInput: !!turn || !!disclosure || !!text?.fileHookDigest || !!text?.imTarget,
					catalog: disclosure && [...definitions.values(), disclosure.search],
					authorizeOperation: async (selected, input, _signal, resource) => {
						const tool = tools.get(selected.name);
						return !!tool && resource === tool.target && tool.accepts(input);
					},
					snapshot: {
						// 不可恢复的租约不能依靠重开时的普通产品快照再次获得权限。
						id: claim
							? `unattended:${claim.digest}`
							: material
								? skillSnapshotId(material.name, material.injection, material.submit)
								: scope.revision,
						inputRequestPreparer: material ? interactivePreparer(material, host) : inputRequestPreparer,
						instructions: disclosure
							? [{ id: "core.tool-index", priority: 250, content: disclosure.instructions }]
							: instructions
								? [
										{
											id: knowledge ? "desktop.knowledge.text" : "desktop.batch.work",
											priority: 0,
											content: instructions,
										},
									]
								: [],
						modelCallFrameComposer: disclosure?.composer,
						contextProviders: [],
						observers: [],
						contextStrategy: new PassthroughContextStrategy(),
						tools: definitions,
						toolPolicy: {
							authorize: async ({ toolName }) => tools.has(toolName) || toolName === disclosure?.search.name,
						},
						tokenBudget: model.contextWindow,
						reservedOutputTokens: model.maxTokens,
					},
					async release() {
						if (claim && !(await host.request("turn.release", claim)).accepted)
							throw new Error("Turn release unconfirmed");
					},
				};
			}
			return createDurableSessionBackend({
				directory,
				bind: async () => ({
					attachControl,
					maxQueueBytes,
					operations,
					sessionId: scope.family,
					agentId: scope.agentId,
					cwd: scope.cwd,
					revision: scope.revision,
					model: runtime,
					product: {
						acceptsPrompt(input) {
							if (text?.imTarget)
								return Object.keys(input).every((k) => k === "text" || k === "messageId") ? "direct" : false;
							if (knowledge)
								return input.messageId === scope.family &&
									input.modelKey === `${model.provider}/${model.id}` &&
									Object.keys(input).every((key) => ["text", "messageId", "modelKey"].includes(key))
									? "direct"
									: false;
							if (input.promptRef && interactive)
								return interactiveSkillInput.safeParse(input).success ? "direct" : false;
							if (input.metadata !== undefined)
								return (
									!!text &&
									!batch &&
									!progressive &&
									!text.fileHookDigest &&
									automationIdentity(input)?.modelKey === `${model.provider}/${model.id}`
								);
							return Object.keys(input).every(
								(key) =>
									key === "text" ||
									key === "messageId" ||
									(key === "promptRef" &&
										matchesSkill(input.promptRef, skill) &&
										!input.text.startsWith("/skill:")) ||
									(key === "modelKey" && !!instructions && input.modelKey === `${model.provider}/${model.id}`),
							);
						},
						restorePromptContext: skill
							? (request) => {
									if (!request.promptRef) return [];
									if (!matchesSkill(request.promptRef, skill)) throw new Error("Unbound Skill reference");
									return [
										{ type: "skill_expansion", content: skill.injection, modelVisible: true, display: false },
									];
								}
							: undefined,
						async acquire({ request, reason, operationId }) {
							if (reason !== "turn" || (!request && !batch)) throw new Error("Expected a plain text prompt");
							const payload = request?.payload;
							if (knowledge) {
								if (!request || request.messageId !== scope.family) throw new Error("Missing knowledge batch");
								return lease({
									turnId: operationId,
									unattended: { messageId: scope.family, digest: operationDigest(request.displayText) },
								});
							}
							if (interactive && payload && typeof payload === "object" && "promptRef" in payload) {
								const {
									promptRef: { name },
									messageId,
								} = interactiveSkillInput.parse(payload);
								if (!messageId || messageId !== request?.messageId)
									throw new Error("Missing Skill input identity");
								const { injection, submit, activate } = await host.request("turn.resource", {
									promptDigest: operationDigest(request.displayText),
									name,
									messageId,
									turnId: operationId,
									revision: scope.revision,
								});
								return lease({ skill: { name, injection, submit, activate } });
							}
							const automation = automationIdentity(payload);
							return lease(automation ? { unattended: automation, turnId: operationId } : undefined);
						},
						async restore(reference) {
							// An interrupted turn cannot recover a disclosure ledger from model text.
							if (
								knowledge ||
								progressive ||
								reference.snapshot !== scope.revision ||
								reference.model !== `${model.provider}/${model.id}`
							)
								throw new Error("Unknown managed binding");
							return lease();
						},
					},
					stream: dispatch,
					async dispose() {},
				}),
			});
		},
	};
}
