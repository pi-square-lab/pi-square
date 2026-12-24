import { isAbsolute, relative, sep } from "node:path";
import type { StreamFunction } from "@tengen/ai";
import {
	type CodingAgentRuntimeComposition,
	createCodingAgentRuntimeComposition,
	createCodingAgentRuntimeSessionSelection,
} from "@tengen/coding-agent/composition";
import { CodingAgentPromptRequestAdapter } from "@tengen/coding-agent/model-context";
import type { RuntimeHostSessionBackend } from "@tengen/runtime-core";
import { PassthroughContextStrategy, type RuntimeInputRequestPreparer } from "@tengen/runtime-core/kernel";
import { createBackgroundCommandService } from "@tengen/runtime-node/coding";
import { type DurablePeer, type DurableProcessScope, operationDigest } from "@tengen/runtime-node/durable";
import { createDurableProductRuntime, type DurableHostBinding, type DurableProduct } from "@tengen/runtime-pi-durable";
import { z } from "zod";
import { managedSummary } from "./managed-summary.js";
import {
	automationIdentity,
	interactiveSkillInput,
	type projectTools,
	skillSnapshotId,
	type textModel,
	workspacePath,
} from "./text-binding.js";

function unavailable(): never {
	throw new Error("Project Worker does not own system capabilities");
}

type ProjectBinding = Pick<DurableHostBinding, "maxQueueBytes" | "attachControl" | "operations"> & {
	directory: string;
	model: ReturnType<typeof textModel>;
	additionalModels?: readonly ReturnType<typeof textModel>[];
	instructions: string;
	dispatch: StreamFunction;
	tools: ReturnType<typeof projectTools>;
	workspace: boolean;
};

// 附件只是引用。保留原提交与历史中的绝对路径，给模型的视图仅包含校验过的相对路径。
function attachmentPolicy(cwd: string) {
	const references = z.array(
		z.strictObject({
			kind: z.literal("file"),
			path: z
				.string()
				.refine(isAbsolute)
				.transform((path) => relative(cwd, path).split(sep).join("/"))
				.pipe(workspacePath),
		}),
	);
	const skill = interactiveSkillInput.extend({ attachments: references.optional() });
	function prepare(preparer: RuntimeInputRequestPreparer | undefined): RuntimeInputRequestPreparer {
		if (!preparer) throw new Error("Missing project input preparer");
		return {
			prepare(request, context) {
				const payload = request.payload;
				if (!payload || typeof payload !== "object" || !("attachments" in payload))
					return preparer.prepare(request, context);
				const { attachments, ...rest } = payload;
				const files = references.parse(attachments);
				const content = `User-selected project file references (relative to the project root; use read_project_file only when necessary): ${JSON.stringify(files)}`;
				return preparer.prepare(
					{
						...request,
						payload: {
							...rest,
							context: [{ type: "project_files", content, modelVisible: true, display: false }],
						},
					},
					context,
				);
			},
		};
	}
	return { references, skill, prepare };
}

/** 不向 Worker 交付本机工具、命令或模型凭据。每次物理调用仍经 Host 核对参数、权限和收据。 */
export function projectWorker(
	scope: DurableProcessScope,
	host: DurablePeer,
	options: ProjectBinding,
): RuntimeHostSessionBackend {
	const { cwd, family: sessionId, revision, agentId } = scope;
	const { directory, model, instructions, dispatch, tools } = options;
	const definitions = new Map([...tools].map(([name, entry]) => [name, entry.definition]));
	const files = options.workspace ? attachmentPolicy(cwd) : undefined;
	const models = [model, ...(options.additionalModels ?? [])];
	const catalog = new Map(models.map((candidate) => [`${candidate.provider}/${candidate.id}`, candidate]));
	const selectable = models.length > 1;
	const skill = files?.skill ?? interactiveSkillInput;
	const skillInput = selectable ? skill.extend({ modelKey: z.string().refine((key) => catalog.has(key)) }) : skill;
	const interactive = !tools.size || !!files;
	const work = [{ id: "desktop.project.work", content: instructions, priority: 0 }];
	const budget = (selected: typeof model) => ({
		tokenBudget: selected.contextWindow,
		reservedOutputTokens: selected.maxTokens,
	});
	const modelKey = `${model.provider}/${model.id}`;
	const product = createDurableProductRuntime({
		directory,
		revision,
		attachControl: options.attachControl,
		maxQueueBytes: options.maxQueueBytes,
		operations: options.operations,
		stream(actual, context, request) {
			const selected = catalog.get(`${actual.provider}/${actual.id}`);
			if (!selected) return unavailable();
			return dispatch(selected, context, request);
		},
		bindProduct({ acquireTurn, modelRuntime }): DurableProduct {
			return {
				acceptsPrompt(input) {
					if (selectable && (!input.modelKey || !catalog.has(input.modelKey))) return false;
					if (input.promptRef) return interactive && skillInput.safeParse(input).success ? "direct" : false;
					if (input.attachments && !files?.references.safeParse(input.attachments).success) return false;
					if (input.metadata !== undefined)
						return !selectable && !tools.size && automationIdentity(input)?.modelKey === modelKey
							? "direct"
							: false;
					return Object.keys(input).every(
						(key) =>
							key === "text" ||
							key === "messageId" ||
							key === "streamingBehavior" ||
							(selectable && key === "modelKey") ||
							(!!files && key === "attachments"),
					);
				},
				async restore(reference) {
					// 恢复只为已核实的旧操作交付结果，不重新领取授权或执行产品 Hook。
					const selected = catalog.get(reference.model);
					if (!tools.size || reference.snapshot !== revision || !selected) return unavailable();
					return {
						modelBinding: await modelRuntime.bind({
							sessionId,
							operationId: reference.turnId,
							reason: "preview",
							signal: new AbortController().signal,
							request: { payload: {}, displayText: "", model: { key: reference.model } },
						}),
						isolateInput: true,
						snapshot: {
							id: revision,
							...budget(selected),
							tools: definitions,
							instructions: work,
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
					const lease = await acquireTurn(context);
					try {
						const actual = lease.modelBinding.model;
						const selected = catalog.get(`${actual.provider}/${actual.id}`);
						if (!selected) return unavailable();
						let preparer = lease.snapshot.inputRequestPreparer;
						let id = revision;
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
						if (claim && (tools.size || !(await host.request("turn.claim", claim)).accepted))
							throw new Error("Turn not authorized");
						return {
							isolateInput: selectable || !!tools.size || !!claim || id !== revision,
							modelBinding: lease.modelBinding,
							catalog: [...definitions.values()],
							async authorizeOperation(selected, input, signal, target) {
								const tool = tools.get(selected.name);
								return !signal.aborted && tool?.target === target && tool.accepts(input);
							},
							snapshot: {
								...lease.snapshot,
								...budget(selected),
								id: claim ? `unattended:${claim.digest}` : id,
								inputRequestPreparer: files ? files.prepare(preparer) : preparer,
								// M3 的窗口授权只包含工作指令和已确认目录，不外发默认页脚或自动贡献的工具。
								modelCallFrameComposer: {
									async compose() {
										return { instructions: work, tools: definitions };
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
									await lease.release();
								}
							},
						};
					} catch (error) {
						await lease.release();
						throw error;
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
					initialModel: model,
					initialThinkingLevel: "off",
					modelRegistry: {
						refresh() {},
						getAvailable: () => [...models],
						find: (provider, id) => catalog.get(`${provider}/${id}`),
						getApiKey: async () => scope.subject,
						setServerToken: unavailable,
						loadRemoteModels: unavailable,
					},
					resolveModePrompt: () => instructions,
					resolveSystemPromptOptions: () => ({ scenario: "project" }),
					hookConfigLayers: [],
					activation: { mode: "explicit", toolNames: [...definitions.keys()] },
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
			return ready.runtimeHostBackend.createAssembly({
				...request,
				agent: createCodingAgentRuntimeSessionSelection({
					sessionId,
					cwd,
					scenario: "project",
					agentMode: "work",
					enableBackgroundTasks: false,
					includeAgentSkills: false,
					sessionRuntimeTools: [...definitions.values()].map((tool) => ({
						tool,
						scopeUse: ["project"],
						category: "external",
					})),
				}),
			});
		},
		async dispose() {
			await (await composition)?.dispose();
		},
	};
}
