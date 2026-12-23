import { join } from "node:path";
import { Type } from "@tengen/ai";
import { CodingAgentPromptRequestAdapter } from "@tengen/coding-agent/model-context";
import { type PromptResourceRef, RuntimeModel } from "@tengen/runtime-core";
import {
	PassthroughContextStrategy,
	type RuntimeInputRequestPreparer,
	type RuntimeToolDefinition,
} from "@tengen/runtime-core/kernel";
import {
	type DurablePeer,
	operationDigest,
	readDurableWorkerInput,
	serveDurableWorker,
	workerModelStream,
} from "@tengen/runtime-node/durable";
import { createDurableSessionBackend, type DurableProductLease } from "@tengen/runtime-pi-durable";
import { managedScope } from "./managed-scope.js";
import {
	assertTextContext,
	automationIdentity,
	inputTool,
	interactiveSkillInput,
	outputTool,
	projectContent,
	readBatchMaterials,
	skillSnapshotId,
	textScope,
} from "./text-binding.js";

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

function projectTools(binding?: ReturnType<typeof textScope>) {
	const tools = new Map<
		string,
		{ target: string; definition: RuntimeToolDefinition; accepts(input: unknown): boolean }
	>();
	async function unavailable(): Promise<never> {
		throw new Error("Direct file access unavailable");
	}
	for (const [index, target] of (binding?.readTargets ?? []).entries()) {
		const name = inputTool(index);
		tools.set(name, {
			target,
			definition: {
				name,
				label: "Read project file",
				description: binding?.instructionDigest
					? `Read the owner-selected reference file${binding.readTargets.length > 1 ? ` #${index + 1} in requested order` : ""} from the read-only batch source directory after approval.`
					: "Read the single text file selected by the project owner after approval.",
				inputSchema: Type.Object({}, { additionalProperties: false }),
				execute: unavailable,
			},
			accepts: (input) =>
				!!input && typeof input === "object" && !Array.isArray(input) && !Object.keys(input).length,
		});
	}
	for (const [index, target] of (binding?.createTargets ?? []).entries()) {
		const name = outputTool(index);
		tools.set(name, {
			target,
			definition: {
				name,
				label: "Create project file",
				description: `Create the owner-selected text output${binding && binding.createTargets.length > 1 ? ` #${index + 1} of ${binding.createTargets.length} in requested order` : ""} after approval. Never overwrites an existing file. Supply only the UTF-8 content (up to 16 KiB).`,
				inputSchema: Type.Object(
					{ content: Type.String({ minLength: 1, maxLength: 16384 }) },
					{ additionalProperties: false },
				),
				execute: unavailable,
			},
			accepts: (input) => projectContent.safeParse(input).success,
		});
	}
	return tools;
}

type SkillMaterial = { name: string; injection: string; submit?: string };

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

function serve(
	binding: (ReturnType<typeof managedScope> & { directory: string }) | ReturnType<typeof textScope>,
	batch?: ReturnType<typeof readBatchMaterials>,
) {
	const { model, directory } = binding;
	const transport = workerModelStream();
	const text = "readTargets" in binding ? binding : undefined;
	const resolveScope = text?.resolveScope;
	const tools = projectTools(text);
	const instructions = batch?.instructions;
	const skill = batch?.skill;
	const inputRequestPreparer = skill && skillPreparer(skill);
	serveDurableWorker(binding.scope, {
		resolveScope,
		handlers: transport.handlers,
		createBackend(host, attachControl, scope) {
			const stream = transport.bind(host);
			const runtime = new RuntimeModel({
				initialModel: model,
				initialThinkingLevel: "off",
				// 仅满足 Backend 的不透明绑定合同，Host 按原租约独立检查授权并解析密钥。
				credentials: { resolve: async () => scope.subject, refreshAuth: async () => undefined },
				catalog: {
					refresh() {},
					listAvailable: () => [model],
					find: (provider, id) => (provider === model.provider && id === model.id ? model : undefined),
				},
			});
			async function lease(
				turn?:
					| { turnId: string; automation: NonNullable<ReturnType<typeof automationIdentity>> }
					| { skill: SkillMaterial },
			): Promise<DurableProductLease> {
				const modelBinding = await runtime.bind();
				const material = turn && "skill" in turn ? turn.skill : undefined;
				const claim =
					turn && "automation" in turn
						? {
								turnId: turn.turnId,
								messageId: turn.automation.messageId,
								digest: turn.automation.digest,
								revision: scope.revision,
							}
						: undefined;
				if (claim && !(await host.request("turn.claim", claim)).accepted) throw new Error("Turn not authorized");
				return {
					modelBinding,
					isolateInput: !!turn,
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
						instructions: instructions ? [{ id: "desktop.batch.work", priority: 0, content: instructions }] : [],
						contextProviders: [],
						observers: [],
						contextStrategy: new PassthroughContextStrategy(),
						tools: new Map([...tools].map(([name, entry]) => [name, entry.definition])),
						toolPolicy: { authorize: async ({ toolName }) => tools.has(toolName) },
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
					// 队列事件与草稿回执限 4 MiB，保留信封、控制项及投影开销。
					maxQueueBytes: 3 * 1024 * 1024,
					operations: tools.size
						? {
								subject: scope.subject,
								tools: [...tools.values()].map(({ target, definition }) => ({
									name: definition.name,
									target,
									description: definition.description,
									parameters: definition.inputSchema,
								})),
								start: (key, input) =>
									host.request("operation.start", { ...key, input }, { deadline: Date.now() + 180000 }),
								get: (key) => host.request("operation.get", key),
								cancel: (key) => host.request("operation.cancel", key),
							}
						: undefined,
					sessionId: scope.family,
					agentId: scope.agentId,
					cwd: scope.cwd,
					revision: scope.revision,
					model: runtime,
					product: {
						acceptsPrompt(input) {
							if (input.promptRef && text && !batch)
								return interactiveSkillInput.safeParse(input).success ? "direct" : false;
							if (input.metadata !== undefined)
								return (
									!!text && !batch && automationIdentity(input)?.modelKey === `${model.provider}/${model.id}`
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
							if (text && !batch && payload && typeof payload === "object" && "promptRef" in payload) {
								const {
									promptRef: { name },
									messageId,
								} = interactiveSkillInput.parse(payload);
								if (!messageId || messageId !== request?.messageId)
									throw new Error("Missing Skill input identity");
								const { injection, submit } = await host.request("turn.resource", {
									promptDigest: operationDigest(request.displayText),
									name,
									messageId,
									turnId: operationId,
									revision: scope.revision,
								});
								return lease({ skill: { name, injection, submit } });
							}
							const automation = automationIdentity(payload);
							return lease(automation ? { automation, turnId: operationId } : undefined);
						},
						async restore(reference) {
							if (reference.snapshot !== scope.revision || reference.model !== `${model.provider}/${model.id}`)
								throw new Error("Unknown managed binding");
							return lease();
						},
					},
					stream(_model, context, options) {
						// 部分文本端点附带推理块。保留历史原件，但只将可见回答及已绑定工具帧送往下一轮。
						const frame = {
							...context,
							messages: context.messages.map((message) =>
								message.role === "assistant"
									? { ...message, content: message.content.filter((part) => part.type !== "thinking") }
									: message,
							),
						};
						assertTextContext(frame, text);
						if (!resolveScope && context.messages.length !== 1) throw new Error("Unexpected managed context");
						return stream(model, frame, {
							signal: options?.signal,
							maxTokens: model.maxTokens,
							cacheRetention: "none",
						});
					},
					// Backend 要求 read 端口；受管文件只能走持久化 Operation，不提供直连路径。
					read: {
						name: "read",
						label: "Read",
						description: "Unavailable in managed text sessions",
						inputSchema: Type.Object({}),
						async execute() {
							throw new Error("File access unavailable");
						},
					},
					async dispose() {},
				}),
			});
		},
	});
}
