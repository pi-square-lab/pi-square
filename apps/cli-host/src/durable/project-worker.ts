import type { StreamFunction } from "@pi-square/ai";
import {
	type CodingAgentRuntimeComposition,
	createCodingAgentRuntimeComposition,
	createCodingAgentRuntimeSessionSelection,
} from "@pi-square/coding-agent/composition";
import {
	ASK_USER_QUESTION_TOOL_DESCRIPTION,
	AskUserQuestionToolInputSchema,
	CODING_AGENT_ASK_USER_QUESTION_TOOL_NAME as ask,
} from "@pi-square/coding-agent/function-extensions";
import { isCodingAgentSessionExecutionToolName } from "@pi-square/coding-agent/host-services";
import { CodingAgentPromptRequestAdapter } from "@pi-square/coding-agent/model-context";
import { bindCodingAgentProjectControls } from "@pi-square/coding-agent/session-extensions";
import { InitializationRollbackScope, type RuntimeHostSessionBackend } from "@pi-square/runtime-core";
import {
	PassthroughContextStrategy,
	type RuntimeToolDefinition,
	type ToolPolicy,
} from "@pi-square/runtime-core/kernel";
import { SessionExtensionFunctionRegistry } from "@pi-square/runtime-core/session-extensions";
import { createBackgroundCommandService } from "@pi-square/runtime-node/coding";
import {
	type DurableParams,
	type DurablePeer,
	type DurableProcessScope,
	type DurableReply,
	operationDigest,
} from "@pi-square/runtime-node/durable";
import {
	createDurableProductRuntime,
	type DurableForkDirectory,
	type DurableHostBinding,
	type DurableProduct,
	type ManualChildRow,
	type ManualChildren,
	manualTeamTool,
} from "@pi-square/runtime-pi-durable";
import { z } from "zod";
import { childInstructions } from "./managed-children.js";
import { managedSummary } from "./managed-summary.js";
import { attachmentPolicy, type projectImages } from "./project-attachments.js";
import { bindProjectInteractions } from "./project-interactions.js";
import { type ProjectToolSurface, projectToolSurface } from "./project-tool-surface.js";
import {
	automationIdentity,
	inputTool,
	interactiveSkillInput,
	projectContextFiles,
	type projectTools,
	skillSnapshotId,
	type textModel,
} from "./text-binding.js";

function unavailable(): never {
	throw new Error("Project Worker does not own system capabilities");
}

type ProjectBinding = Pick<DurableHostBinding, "maxQueueBytes" | "attachControl" | "operations"> & {
	directory: string;
	model: ReturnType<typeof textModel>;
	additionalModels?: readonly ReturnType<typeof textModel>[];
	instructions: string;
	agentMode: "coding" | "work";
	historyTree?: true;
	autoCompaction?: true;
	forks?: DurableForkDirectory;
	parent: string;
	planMode: boolean;
	productContext?: { instructions?: string; pluginEffects?: true };
	dispatch: StreamFunction;
	childStream?(ticket: string): StreamFunction;
	tools: ReturnType<typeof projectTools>;
	workspace: boolean;
	images?: ReturnType<typeof projectImages>;
	dynamic?: true;
	registerTools?(surface?: ProjectToolSurface, frame?: DurableReply<"tools.frame">): void;
};

async function bindDynamicTools(
	host: DurablePeer,
	resources: InitializationRollbackScope,
	request: DurableParams<"tools.bind">,
	signal: AbortSignal,
	registerTools: ProjectBinding["registerTools"],
) {
	signal.throwIfAborted();
	const { turnId, revision } = request;
	// 领取结果未确认时也要按原轮次收回。不确认释放就不能复用此连接。
	resources.defer({
		id: "desktop-tools",
		async rollback() {
			try {
				if (!(await host.request("tools.release", { turnId, revision })).accepted)
					throw new Error("Project tool release unconfirmed");
			} catch (error) {
				host.close();
				throw error;
			}
		},
	});
	const catalog = await host.request("tools.bind", request);
	const { tools } = catalog;
	signal.throwIfAborted();
	// 协议已校验来源和 JSON 结构。这里只创建本轮声明；实际执行必须有对应版本的物理操作路由。
	const surface = projectToolSurface(catalog);
	const targets = new Map<string, string>();
	const operationTools = tools.map(({ name, owner, version, description, parameters }) => {
		if (
			!name.trim() ||
			name.trim() !== name ||
			!owner.trim() ||
			targets.has(name) ||
			isCodingAgentSessionExecutionToolName(name) ||
			["subagent_master", "get_goal", "create_goal", "update_goal", "todo", "exit_plan_mode", ask].includes(name)
		)
			throw new Error("Invalid project tool declaration");
		const target = `desktop:${version}`;
		targets.set(name, target);
		return { name, description, parameters, target };
	});
	resources.defer({
		id: "tool-names",
		rollback() {
			targets.clear();
			registerTools?.();
		},
	});
	registerTools?.(surface);
	return { ...surface, targets, operationTools };
}

/** 不向 Worker 交付本机工具、命令或模型凭据。每次物理调用仍经 Host 核对参数、权限和收据。 */
export function projectWorker(
	scope: DurableProcessScope,
	host: DurablePeer,
	options: ProjectBinding,
): RuntimeHostSessionBackend {
	const { cwd, family: sessionId, revision, agentId } = scope;
	const { directory, model, instructions, dispatch, tools, dynamic } = options;
	if (dynamic && (tools.size || options.workspace || !options.operations || options.operations.tools.length))
		throw new Error("Invalid dynamic project scope");
	const definitions = new Map([...tools].map(([name, entry]) => [name, entry.definition]));
	const { childStream } = options;
	if (childStream) definitions.set(manualTeamTool.name, manualTeamTool);
	const files = options.workspace;
	const attachments = files || options.images ? attachmentPolicy(cwd, files, options.images) : undefined;
	const models = [model, ...(options.additionalModels ?? [])];
	const catalog = new Map(models.map((candidate) => [`${candidate.provider}/${candidate.id}`, candidate]));
	const hasReasoning = models.some((candidate) => candidate.reasoning);
	const selectable = models.length > 1 || hasReasoning;
	const skill = attachments
		? interactiveSkillInput.extend({ attachments: attachments.references.optional() })
		: interactiveSkillInput;
	const skillInput = selectable
		? skill.extend({
				modelKey: z.string().refine((key) => catalog.has(key)),
				...(hasReasoning && { reasoning: z.string().optional() }),
			})
		: skill;
	const interactive = dynamic ? !!options.historyTree : !tools.size || files;
	const modeInstructions = [{ id: `desktop.project.${options.agentMode}`, content: instructions, priority: 0 }];
	const budget = (selected: typeof model) => ({
		tokenBudget: selected.contextWindow,
		reservedOutputTokens: selected.maxTokens,
	});
	const modelKey = `${model.provider}/${model.id}`;
	const interactions = options.planMode ? new SessionExtensionFunctionRegistry() : undefined;
	let controls: ReturnType<typeof bindCodingAgentProjectControls> | undefined;
	let rows: readonly ManualChildRow[] = [];
	let reviewsSettled = false;
	let stop: (ids: readonly string[]) => Promise<void> = unavailable;
	let result: (id: string) => Promise<string | undefined> = unavailable;
	const manualChildren: ManualChildren | undefined = childStream
		? {
				instructions: childInstructions,
				revoked: host.signal,
				async approve(request, signal) {
					const cancel = () => {
						void host.request("child.cancel", { taskId: request.taskId }).catch(() => host.close());
					};
					signal.throwIfAborted();
					signal.addEventListener("abort", cancel, { once: true });
					try {
						const { ticket } = await host.request(
							"child.authorize",
							{ ...request, revision },
							{ deadline: Date.now() + 120000 },
						);
						return ticket && !signal.aborted ? childStream(ticket) : undefined;
					} finally {
						signal.removeEventListener("abort", cancel);
					}
				},
				changed(items, interrupt, readResult, settled) {
					reviewsSettled = settled;
					result = readResult;
					rows = items;
					stop = interrupt;
					if (!controls) throw new Error("Missing child controls");
					return controls.childObservation();
				},
			}
		: undefined;
	const product = createDurableProductRuntime({
		forks: options.forks,
		manualChildren,
		internalInput: options.productContext ? { resolve: async () => controls?.start() } : undefined,
		directory,
		revision,
		attachControl: options.attachControl,
		maxQueueBytes: options.maxQueueBytes,
		operations: options.operations,
		historyTree: options.historyTree,
		stream(actual, context, request) {
			const selected = catalog.get(`${actual.provider}/${actual.id}`);
			if (!selected) return unavailable();
			return dispatch(selected, context, request);
		},
		bindProduct({ acquireTurn, modelRuntime, extensionHost }): DurableProduct {
			if (options.productContext) {
				if (!extensionHost) throw new Error("Missing product extensions");
				controls = bindCodingAgentProjectControls(
					extensionHost,
					manualChildren
						? {
								read: () => rows,
								settled: () => reviewsSettled,
								stop: (ids) => stop(ids),
								result: (id) => result(id),
							}
						: undefined,
					options.planMode,
				);
			}
			const controlTools = new Map(controls?.tools.map((tool) => [tool.name, tool]));
			const reviewTool = controls?.reviewTool;
			const reviewDeclaration = reviewTool
				? [
						{
							name: reviewTool.name,
							description: reviewTool.description,
							inputSchema: reviewTool.inputSchema,
							preserveInteraction: true as const,
						},
					]
				: [];
			const planRevision = `plan:${revision}`;
			const questionDeclaration = interactions
				? [
						{
							name: ask,
							description: ASK_USER_QUESTION_TOOL_DESCRIPTION,
							inputSchema: AskUserQuestionToolInputSchema,
							preserveInteraction: true as const,
						},
					]
				: [];
			const interactiveRevision = `interactive:${revision}`;
			const reviewRevision = `interactive:${planRevision}`;
			return {
				queuedReasoning: hasReasoning ? true : undefined,
				acceptsPrompt(input) {
					if (selectable && (!input.modelKey || !catalog.has(input.modelKey))) return false;
					const selected = input.modelKey ? catalog.get(input.modelKey) : undefined;
					if (
						selected?.reasoning
							? !input.reasoning || !selected.reasoningLevels?.includes(input.reasoning)
							: input.reasoning !== undefined
					)
						return false;
					if (input.promptRef) return interactive && skillInput.safeParse(input).success ? "direct" : false;
					if (input.attachments !== undefined && !attachments?.references.safeParse(input.attachments).success)
						return false;
					if (input.metadata !== undefined)
						return !dynamic && !selectable && !tools.size && automationIdentity(input)?.modelKey === modelKey
							? "direct"
							: false;
					return Object.keys(input).every(
						(key) =>
							key === "text" ||
							key === "messageId" ||
							key === "streamingBehavior" ||
							(selectable && key === "modelKey") ||
							(selected?.reasoning && key === "reasoning") ||
							(!!attachments && key === "attachments"),
					);
				},
				async restore(reference) {
					// 恢复只为已核实的旧操作交付结果，不重新领取授权或执行产品 Hook。
					const selected = catalog.get(reference.model);
					const questions = !!interactions && [interactiveRevision, reviewRevision].includes(reference.snapshot);
					const planning = !!reviewTool && [planRevision, reviewRevision].includes(reference.snapshot);
					if (dynamic || !tools.size || (!questions && !planning && reference.snapshot !== revision) || !selected)
						return unavailable();
					return {
						modelBinding: await modelRuntime.bind({
							sessionId,
							operationId: reference.turnId,
							reason: "preview",
							signal: new AbortController().signal,
							request: { payload: {}, displayText: "", model: { key: reference.model } },
						}),
						isolateInput: true,
						catalog: [
							...definitions.values(),
							...controlTools.values(),
							...(planning ? reviewDeclaration : []),
							...(questions ? questionDeclaration : []),
						],
						snapshot: {
							id: reference.snapshot,
							...budget(selected),
							tools: definitions,
							instructions: modeInstructions,
							contextStrategy: new PassthroughContextStrategy(),
							contextProviders: [],
							observers: [],
							toolPolicy: { authorize: async () => false },
						},
						async release() {},
					};
				},
				async acquire(context) {
					const { request, reason, operationId: turnId } = context;
					if (
						reason === "turn"
							? !request
							: !interactive || (reason !== "manual_compaction" && reason !== "context_summary")
					)
						throw new Error("Unsupported project admission");
					const automation = automationIdentity(request?.payload);
					const claim = automation && {
						turnId,
						messageId: automation.messageId,
						digest: automation.digest,
						revision,
					};
					if (dynamic && claim) throw new Error("Unexpected dynamic automation");
					const plan = controls?.bindPlan();
					const lease = await acquireTurn(context);
					const resources = new InitializationRollbackScope();
					resources.defer({ id: "product", rollback: () => lease.release() });
					try {
						const actual = lease.modelBinding.model;
						const selected = catalog.get(`${actual.provider}/${actual.id}`);
						if (!selected) return unavailable();
						const compression =
							options.autoCompaction && interactive && reason === "turn" && !claim
								? await host.request("turn.compression", {
										turnId,
										revision,
										modelKey: `${selected.provider}/${selected.id}`,
									})
								: undefined;
						const planning = plan?.isPlanActive();
						const review = planning && interactions && reviewTool;
						const questions = !!interactions && reason === "turn" && !claim;
						if (interactions && questions)
							bindProjectInteractions(
								interactions,
								host,
								resources,
								sessionId,
								{ turnId, revision, modelKey: `${selected.provider}/${selected.id}` },
								review ? plan : undefined,
							);
						let preparer = lease.snapshot.inputRequestPreparer;
						let id = questions ? (review ? reviewRevision : interactiveRevision) : revision;
						const payload = request?.payload;
						if (request && payload && typeof payload === "object" && "promptRef" in payload) {
							const {
								messageId,
								promptRef: { name },
							} = skillInput.parse(payload);
							if (!interactive || !messageId || request.messageId !== messageId)
								throw new Error("Missing Skill input identity");
							const { injection, submit, activate } = await host.request("turn.resource", {
								promptDigest: operationDigest(request.displayText),
								name,
								messageId,
								turnId,
								revision,
							});
							if (submit || activate) throw new Error("Unexpected project Skill capabilities");
							id = skillSnapshotId(name, injection);
							preparer = new CodingAgentPromptRequestAdapter({
								resolvePromptResource(text, promptRef) {
									if (promptRef?.kind !== "skill" || promptRef.name !== name)
										throw new Error("Unbound project Skill");
									return { text, promptRef, skillInjection: injection };
								},
							});
						}
						// 拒绝 Skill 时不应启动 MCP 或取得处理器；摘要也不需要任何动态工具。
						const bound =
							dynamic && reason === "turn" && !planning
								? await bindDynamicTools(
										host,
										resources,
										{ turnId, modelKey: `${selected.provider}/${selected.id}`, revision },
										context.signal,
										options.registerTools,
									)
								: undefined;
						const turnTools = bound ? new Map([...definitions, ...bound.definitions]) : definitions;
						const composer = lease.snapshot.modelCallFrameComposer;
						if (!composer) throw new Error("Missing product frame composer");
						const toolPolicy: ToolPolicy =
							bound || planning
								? {
										async authorize(call, signal) {
											return (
												!signal.aborted &&
												call.sessionId === sessionId &&
												call.turnId === turnId &&
												(!plan?.isPlanActive() ||
													call.toolName === "todo" ||
													call.toolName === ask ||
													call.toolName === "exit_plan_mode" ||
													(files && call.toolName === inputTool(0))) &&
												(turnTools.has(call.toolName) ||
													call.toolName === bound?.disclosure?.search.name ||
													controlTools.has(call.toolName) ||
													(questions && call.toolName === ask) ||
													(!!review && call.toolName === review.name && plan?.isPlanActive() === true)) &&
												lease.snapshot.toolPolicy.authorize(call, signal)
											);
										},
									}
								: lease.snapshot.toolPolicy;
						if (claim && (tools.size || !(await host.request("turn.claim", claim)).accepted))
							throw new Error("Turn not authorized");
						return {
							compaction: compression?.budget && { automatic: true, ...compression.budget },
							isolateInput:
								!!planning ||
								!!dynamic ||
								selectable ||
								!!tools.size ||
								!!claim ||
								(id !== revision && id !== interactiveRevision),
							modelBinding: lease.modelBinding,
							catalog: [
								...turnTools.values(),
								...(bound?.disclosure ? [bound.disclosure.search] : []),
								...controlTools.values(),
								...(review ? reviewDeclaration : []),
								...(questions ? questionDeclaration : []),
							],
							operationTools: bound?.operationTools,
							async authorizeOperation(selected, input, signal, target) {
								if (plan?.isPlanActive() && (!files || selected.name !== inputTool(0))) return false;
								if (bound)
									return (
										!signal.aborted &&
										bound.targets.get(selected.name) === target &&
										!!input &&
										typeof input === "object" &&
										!Array.isArray(input)
									);
								const tool = tools.get(selected.name);
								return !signal.aborted && tool?.target === target && tool.accepts(input);
							},
							snapshot: {
								...lease.snapshot,
								tools: bound ? new Map([...lease.snapshot.tools, ...bound.definitions]) : lease.snapshot.tools,
								toolPolicy,
								...budget(selected),
								id: claim ? `unattended:${claim.digest}` : id,
								inputRequestPreparer: attachments ? attachments.prepare(preparer) : preparer,
								...controls?.bindTurn(lease.snapshot),
								modelCallFrameComposer: {
									async compose(context) {
										let hidden: readonly string[] = [];
										if (bound && options.productContext?.pluginEffects) {
											const effects = await host.request(
												"tools.frame",
												{ turnId, revision, modelKey: `${selected.provider}/${selected.id}` },
												{ deadline: Date.now() + 120_000 },
											);
											context.signal.throwIfAborted();
											const tools = new Map(context.frame.tools);
											for (const name of effects.hidden) {
												if (!bound.targets.has(name)) throw new Error("Unbound plugin tool");
												tools.delete(name);
											}
											hidden = effects.hidden;
											options.registerTools?.(bound, effects);
											const instructions = [
												...context.frame.instructions,
												...effects.blocks.map(({ id, content, priority }) => ({ id, content, priority })),
											];
											context = { ...context, frame: { ...context.frame, tools, instructions } };
										}
										const projection = bound?.disclosure?.project(hidden);
										if (projection && bound) {
											const tools = new Map(context.frame.tools);
											for (const name of bound.targets.keys()) tools.delete(name);
											for (const [name, tool] of projection.listed) tools.set(name, tool);
											context = { ...context, frame: { ...context.frame, tools } };
										}
										if (plan?.isPlanActive() && context.frame.tools.has(manualTeamTool.name)) {
											const tools = new Map(context.frame.tools);
											tools.delete(manualTeamTool.name);
											context = { ...context, frame: { ...context.frame, tools } };
										}
										const frame = await composer.compose(context);
										// 两种范围都核对模式正文；只有另行批准的项目可以外发完整帧。
										const mode = frame.promptCacheSystemPromptBlocks?.find(
											(block) => block.id === "core.mode",
										);
										if (
											!mode ||
											frame.instructions.length !== 1 ||
											frame.instructions[0].content.slice(mode.start, mode.start + mode.length) !==
												instructions
										)
											throw new Error("Unverified project mode prompt");
										// 保留原声明，不向物理端传递产品仅供模型使用的额外参数或本机执行函数。
										const visible = new Map<string, RuntimeToolDefinition>();
										for (const name of frame.tools.keys()) {
											// 按需目录只裁剪动态工具。独立授权的本轮固定声明不在索引内。
											const original = projection
												? (projection.listed.get(name) ?? definitions.get(name))
												: turnTools.get(name);
											if (original) visible.set(name, original);
											else if (
												controlTools.has(name) ||
												(questions && name === ask) ||
												(review && name === review.name && plan?.isPlanActive())
											)
												visible.set(name, frame.tools.get(name)!);
										}
										const base = controls ? frame.instructions : modeInstructions;
										return {
											instructions: projection?.instructions
												? [
														...base,
														{ id: "core.tool-index", priority: 250, content: projection.instructions },
													]
												: base,
											tools: visible,
										};
									},
								},
								manualCompactionStrategy: undefined,
								contextSummaryStrategy: interactive
									? managedSummary(selected, instructions, dispatch)
									: undefined,
							},
							async release() {
								try {
									if (claim && !(await host.request("turn.release", claim)).accepted)
										throw new Error("Turn release unconfirmed");
								} finally {
									await resources.dispose("Project turn release failed");
								}
							},
						};
					} catch (error) {
						return resources.rollback(error, "Project turn acquisition and rollback failed");
					}
				},
			};
		},
	});
	let composition: Promise<CodingAgentRuntimeComposition> | undefined;
	return {
		async createAssembly(request) {
			if (
				request.sessionId !== sessionId ||
				(options.parent !== sessionId &&
					(!request.sessionPath ||
						options.forks?.resolve(sessionId, request.sessionPath)?.familyId !== options.parent)) ||
				request.cwd !== cwd ||
				request.agent ||
				request.executionMode !== "sandbox"
			)
				throw new Error("Project Worker scope mismatch");
			composition ??= createCodingAgentRuntimeComposition(
				{
					cwd,
					scenario: "project",
					conversationDir: directory,
					createConversationPersistence: product.createConversationPersistence,
					sessionExtensionFunctions: interactions,
					initialModel: model,
					initialThinkingLevel: model.defaultReasoningLevel ?? "off",
					modelRegistry: {
						refresh() {},
						getAvailable: () => [...models],
						find: (provider, id) => catalog.get(`${provider}/${id}`),
						getApiKey: async () => scope.subject,
						setServerToken: unavailable,
						loadRemoteModels: unavailable,
					},
					resolveSystemPromptOptions: () => ({
						scenario: "project",
						modePrompt: instructions,
						contextFiles: projectContextFiles(cwd, options.productContext),
					}),
					hookConfigLayers: [],
					activation: {
						mode: "explicit",
						toolNames: [...definitions.keys(), ...(options.productContext ? ["todo"] : [])],
					},
					generateCompaction: unavailable,
					createToolEnvironment: () => ({ registrations: [], dispose() {} }),
					createSessionExecutionEnvironment: () => ({
						registrations: [],
						sandbox: { createToolSet: () => undefined },
						backgroundService: createBackgroundCommandService({
							processOperations: { spawn: unavailable },
							outputStore: { create: unavailable },
						}),
						dispose() {},
					}),
				},
				product.createBackend,
			);
			const ready = await composition;
			if (ready.agentRuntime.agentId !== agentId) throw new Error("Project Agent mismatch");
			const assembly = await ready.runtimeHostBackend.createAssembly({
				...request,
				agent: createCodingAgentRuntimeSessionSelection({
					sessionId,
					cwd,
					scenario: "project",
					agentMode: options.agentMode,
					enableBackgroundTasks: false,
					includeAgentSkills: false,
					sessionRuntimeTools: [...definitions.values()].map((tool) => ({
						tool,
						scopeUse: ["project"],
						category: "external",
						...(files && tool.name === inputTool(0) && { planModeVisibility: "project-read" as const }),
					})),
				}),
			});
			return controls ? { ...assembly, extensionHost: controls.endpoints } : assembly;
		},
		async dispose() {
			interactions?.close();
			await (await composition)?.dispose();
		},
	};
}
