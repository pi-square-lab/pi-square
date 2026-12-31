import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
	type BatchSource,
	type CliTextOptions,
	textBinding as createManagedTextBinding,
	declareMcp,
	type FileHookGrant,
	type KnowledgePlan,
	type McpGrant,
	mcpInput,
	mcpName,
	submitArgs,
	workspaceApproval,
} from "@pi-square/cli-host/durable/text-binding";
import {
	CODING_AGENT_KNOWLEDGE_TEXT_GUIDE,
	createCodingAgentRuntimeSessionSelection,
} from "@pi-square/coding-agent/composition";
import { getCompactThreshold, selectSkillTools } from "@pi-square/coding-agent/model-context";
import { captureSkillPrompt, captureStaticSkillPrompt, type Skill } from "@pi-square/coding-agent/resources";
import { projectControlContract } from "@pi-square/coding-agent/session-extensions";
import { sha256Hex } from "@pi-square/remote-control";
import type { SessionConfig } from "@pi-square/runtime-core";
import {
	createDurableProcesses,
	createDurableSessionDirectory,
	type DurableCatalogRow,
	type DurableHandlers,
	operationDigest,
} from "@pi-square/runtime-node/durable";
import { getModePrompt } from "../agent-modes/index.js";
import { mainT } from "../i18n/index.js";
import { imageCacheRoot } from "../image-cache/image-cache-service.js";
import { managedAnnotations } from "../message-annotations/managed.js";
import { getDesktopRuntimeConfigurationService } from "../runtime-configuration/runtime-configuration-composition.js";
import type { contentOperations } from "./coexist-content.js";
import { type AutomationAuthority, bindAutomation } from "./durable-automation.js";
import { reportDirectoryProblem } from "./durable-control-summary.js";
import type { PageAuthority } from "./durable-page-operation.js";
import type { DesktopDurableProject } from "./durable-project.js";
import { managedCommandTasks } from "./managed-command-tasks.js";
import { managedDirectoryReader } from "./managed-directory-reader.js";
import { managedInteractions } from "./managed-interactions.js";
import { type ConfirmInterruptedTool, withMcpRecovery } from "./managed-mcp-recovery.js";
import { type ConfirmOperation, managedToolBridge } from "./managed-tool-bridge.js";

type SubmitHook = { family: string; skill: Skill; program: string; provision: boolean };

function skillDigest({ name, filePath, baseDir, content }: Skill) {
	return operationDigest([name, filePath, baseDir, content]);
}

function bindSubmitHook({ family, skill, program, provision }: SubmitHook) {
	const { contribution } = captureSkillPrompt(skill);
	const command = { type: "command", command: process.execPath, args: submitArgs(program) };
	if (!contribution || !isDeepStrictEqual(contribution.configuration, { UserPromptSubmit: [{ hooks: [command] }] }))
		throw new Error("Unapproved Skill Hook declaration");
	return { family, name: skill.name, baseDir: skill.baseDir, program, provision, digest: skillDigest(skill) };
}

/** 仅显式装配的受管项目；不会从窗口、会话内容或设置文件选择可执行入口。 */
export function createManagedDesktopProject(
	options: CliTextOptions & {
		automation?: AutomationAuthority;
		knowledge?: { plan: KnowledgePlan; verify: NonNullable<DurableHandlers["turn.verify"]> };
		/** 仅已签发族允许经交互入口重开固定文本配置；不从读取权、设备连接或自动化授权推断。 */
		interactiveTextFamilies?: ReadonlySet<string>;
		/** 由测试版主进程选定，允许原项目窗口从已授权的族中新建。 */
		desktopText?: {
			verify(): void;
			projectFamilies?: true;
			conversation?: true;
			autoCompaction?: true;
			productContext?: { instructions?: string; manualChildren?: true; pluginEffects?: true };
			additionalModels?: readonly CliTextOptions["model"][];
			additionalService?: Pick<CliTextOptions, "model" | "resolveCredential">;
			mcp?: McpGrant;
			workspace?: {
				provision: boolean;
				edit?: true;
				command?: { windowsSandboxHostPath: string; shellPath: string; background?: true };
				commandTempRoot?: string;
			};
			dynamic?: { source: "plugin" | "mcp"; provision: boolean };
			confirmOperation?: ConfirmOperation;
			content?: { version: string; provision: boolean; connect: typeof contentOperations };
			remote?: { provision: boolean; connect(binding: PageAuthority): DurableHandlers };
			confirmCancellation?(operationId: string, command?: "completed" | "failed"): Promise<boolean>;
			confirmInterruptedTool?: ConfirmInterruptedTool;
			showPendingOperations?(count: number, references: readonly string[]): Promise<void>;
		};
		/** 由受信资源发现器按族提供当前已启用的材料，不接受请求指定的文件路径。 */
		interactiveSkills?: (
			family: string,
			name: string,
			signal: AbortSignal,
		) => readonly Skill[] | Promise<readonly Skill[]>;
		/** 程序必须由受信宿主独立提供，不能从文档、请求或模型输出选取。 */
		submitHook?: SubmitHook;
		/** 仅来自已审查的宿主配置，不能取自项目文档或模型。 */
		toolHooks?: FileHookGrant;
		mobileApproval?: {
			family: string;
			pairingId: string;
			mobileIdentityKey: string;
			tool: FileHookGrant["tool"];
			signal: AbortSignal;
		};
		readApproval?: { title: string; message: string };
		createApproval?: { title: string; message: string };
		batch?: {
			systemPrompt: string;
			sourcePath: string;
			source?: BatchSource;
			env: Record<string, string>;
			agent: NonNullable<SessionConfig["agent"]>;
			skill?: Skill;
		};
	},
): DesktopDurableProject {
	if (options.executionMode !== "sandbox") throw new Error("Expected sandbox project");
	const { directory, entries } = options;
	const batch = options.batch && structuredClone(options.batch);
	const interactive = new Set(options.interactiveTextFamilies);
	const { interactiveSkills, progressiveTools, knowledge, desktopText } = options;
	const conversation = desktopText?.conversation;
	if (
		conversation &&
		(!desktopText.projectFamilies ||
			Object.keys(desktopText).some((key) => !["conversation", "verify", "projectFamilies"].includes(key)) ||
			interactiveSkills ||
			options.projectRead ||
			options.projectCreate)
	)
		throw new Error("Invalid conversation scope");
	if (
		desktopText &&
		(!interactive.size ||
			interactive.size !== options.leases.size ||
			(desktopText.projectFamilies &&
				(options.automation || desktopText.mcp || desktopText.content || desktopText.remote)) ||
			options.submitHook ||
			[
				desktopText.dynamic,
				desktopText.workspace || (interactiveSkills && !(desktopText.dynamic && desktopText.projectFamilies)),
				options.automation,
				desktopText.mcp,
				desktopText.content,
				desktopText.remote,
			].filter(Boolean).length > 1 ||
			options.mobileApproval)
	)
		throw new Error("Expected dedicated desktop project");
	if (
		knowledge &&
		(options.automation || batch || interactive.size || (options.workerCount && options.workerCount !== 1))
	)
		throw new Error("Expected isolated knowledge round");
	if (
		(progressiveTools || options.toolHooks) &&
		(options.automation || !interactive.size || interactive.size !== options.leases.size)
	)
		throw new Error("Expected dedicated interactive tool scope");
	if (interactiveSkills && !interactive.size) throw new Error("Missing interactive Skill binding");
	if (interactive.size && (batch || options.singleDispatch || [...interactive].some((id) => !options.leases.has(id))))
		throw new Error("Invalid interactive text binding");
	if (batch) {
		const tmp = join(options.scope.cwd, ".tmp");
		const expected = createCodingAgentRuntimeSessionSelection({
			scenario: "batch",
			agentMode: "work",
			systemPromptAddon: batch.systemPrompt,
			enableBackgroundTasks: false,
		});
		if (
			!batch.systemPrompt.trim() ||
			options.projectRead ||
			options.leases.size !== 1 ||
			(options.workerCount ?? 1) !== 1 ||
			expected.id !== options.scope.agentId ||
			!isDeepStrictEqual(expected, batch.agent) ||
			!isDeepStrictEqual(batch.env, { TMPDIR: tmp, TEMP: tmp, TMP: tmp })
		)
			throw new Error("Invalid managed batch policy");
	}
	const submit = options.submitHook && bindSubmitHook(options.submitHook);
	if (submit && (!interactiveSkills || !interactive.has(submit.family))) throw new Error("Missing Hook authorization");
	const mcp = desktopText?.mcp && structuredClone(desktopText.mcp);
	const declaration = mcp && declareMcp(mcp);
	const content = desktopText?.content,
		remote = desktopText?.remote;
	const binding = createManagedTextBinding(
		{
			...options,
			desktopInstructions: desktopText ? getModePrompt("work") : undefined,
			codingInstructions: desktopText?.projectFamilies ? getModePrompt("coding") : undefined,
			imageCacheRoot: desktopText?.projectFamilies && !conversation ? imageCacheRoot : undefined,
			projectFamilies: desktopText?.projectFamilies,
			autoCompaction: desktopText?.autoCompaction,
			productContext: desktopText?.productContext,
			additionalModels: desktopText?.additionalModels,
			additionalService: desktopText?.additionalService,
			desktopMcp: mcp,
			desktopWorkspace: desktopText?.workspace,
			desktopDynamic: desktopText?.dynamic,
			desktopContent: content && { version: content.version, provision: content.provision },
			desktopRemote: remote && { provision: remote.provision },
		},
		batch ? `${getModePrompt("work")}\n\n${batch.systemPrompt}` : undefined,
		batch?.skill && captureStaticSkillPrompt(batch.skill),
		batch?.source && { ...batch.source, root: batch.sourcePath },
		submit,
		knowledge && { plan: knowledge.plan, guide: CODING_AGENT_KNOWLEDGE_TEXT_GUIDE },
	);
	const { cwd, agentId, revision } = binding.scope;
	const ids = [...options.leases.keys()];
	const selectedModel = `${options.model.provider}/${options.model.id}`;
	const models = [options.model, ...(desktopText?.additionalModels ?? [])];
	if (desktopText?.additionalService) models.push(desktopText.additionalService.model);
	const mobile = options.mobileApproval && { ...options.mobileApproval };
	if (
		mobile &&
		(options.automation ||
			!interactive.has(mobile.family) ||
			!mobile.pairingId.trim() ||
			!mobile.mobileIdentityKey.trim() ||
			!(mobile.signal instanceof AbortSignal) ||
			![...binding.inputs, ...binding.outputs].some((item) => item.tool === mobile.tool))
	)
		throw new Error("Invalid mobile approval grant");
	const pairing = mobile && sha256Hex(JSON.stringify([mobile.pairingId, mobile.mobileIdentityKey]));
	if (options.automation && (batch || options.singleDispatch || options.projectRead))
		throw new Error("Unsupported managed automation policy");
	const description = options.readApproval && { ...options.readApproval };
	if (binding.inputs.length && (!description?.title.trim() || !description.message.trim()))
		throw new Error("Missing read approval description");
	const create = options.createApproval && { ...options.createApproval };
	if (binding.outputs.length && (!create?.title.trim() || !create.message.trim()))
		throw new Error("Missing create approval description");
	const closing = new AbortController();
	const canAccessDurable = (id: string) => !closing.signal.aborted && binding.canAccessDurable(id);
	const isInteractive = (id: string) => interactive.has(id) || (!!binding.issueFamily && !!binding.resolveScope(id));
	const automation =
		options.automation &&
		bindAutomation(options.automation, selectedModel, {
			resolveScope: binding.resolveScope,
			outputs: binding.outputs,
			canAccessDurable,
		});
	let connections: Pick<ReturnType<typeof createDurableProcesses>, "committedTools" | "hostConnection"> | undefined;
	const manual = desktopText?.productContext?.manualChildren;
	if ((manual || desktopText?.dynamic || desktopText?.workspace?.command) && !desktopText?.confirmOperation)
		throw new Error("Missing operation approver");
	const dynamic =
		desktopText?.dynamic &&
		managedToolBridge({
			source: desktopText.dynamic.source,
			allowMessages: binding.hasProductContext,
			loadOnDemand: (family) =>
				!!desktopText.projectFamilies &&
				binding.hasHistoryTree(family) &&
				getDesktopRuntimeConfigurationService().readToolDisclosureMode() === "progressive",
			committed: desktopText.productContext?.pluginEffects
				? (family, connection, turnId) => {
						if (!connections) throw new Error("Missing project connection");
						return connections.committedTools(family, connection, turnId);
					}
				: undefined,
			models,
			verify: desktopText.verify,
			confirm: desktopText.confirmOperation!,
			signal: closing.signal,
			resolve: (family) => (canAccessDurable(family) ? binding.resolveScope(family) : undefined),
			connection: (family) => connections?.hostConnection(family),
		});
	const annotations =
		desktopText?.confirmOperation && !remote
			? managedAnnotations({
					entries,
					models,
					confirm: desktopText.confirmOperation,
					proxy: options.proxy,
					useProxy: options.useProxy,
					signal: closing.signal,
					lease: binding.leaseSignal,
					resolveCredential: options.resolveCredential,
					additionalService: desktopText.additionalService,
				})
			: undefined;
	const reader = managedDirectoryReader(entries, closing.signal);
	function read<T>(request: object, requiredFamily?: string) {
		return reader.read<T>(request, () => {
			if (requiredFamily !== undefined && !canAccessDurable(requiredFamily))
				throw new Error("Desktop directory unavailable");
			return {
				directory,
				binding: { cwd, agentId, revision },
				families: ids.filter(canAccessDurable),
				projectForks: binding.storageFamily ? true : undefined,
				codingDigest: binding.codingDigest,
				projectSubject:
					binding.issueFamily && canAccessDurable(binding.scope.family) ? binding.scope.subject : undefined,
			};
		});
	}
	return {
		cwd,
		directory,
		canAccessDurable,
		resolveScope: binding.resolveScope,
		historySignal(id) {
			const scope = binding.resolveScope(id);
			if (!scope) throw new Error("Unknown managed session");
			return AbortSignal.any([closing.signal, binding.leaseSignal(scope)]);
		},
		batch: batch
			? {
					family: binding.scope.family,
					outputs: new Map(binding.outputs.map(({ tool, file }) => [tool, file])),
					acceptsSelection: (sourcePath, modelKey, skillName) =>
						(!batch.source || sourcePath === batch.sourcePath) &&
						(modelKey === undefined || modelKey === selectedModel) &&
						skillName === batch.skill?.name,
					matches: (config) =>
						config.sessionDir === directory &&
						isDeepStrictEqual(config.agent, batch.agent) &&
						isDeepStrictEqual(config.env, batch.env),
				}
			: undefined,
		automation,
		attachToolSources: dynamic?.attach,
		allowsTextInteraction: (id) => isInteractive(id) && canAccessDurable(id),
		desktopText: desktopText
			? {
					families: ids,
					issueFamily: binding.issueFamily,
					storageFamily: binding.storageFamily,
					modeFor: binding.modeFor,
					canFork: binding.canFork,
					reportPending:
						desktopText.projectFamilies && desktopText.showPendingOperations
							? async (id, path) => {
									desktopText.verify();
									const { count, references } = await read<{ count: number; references: string[] }>(
										{ kind: "pending", id, path },
										id,
									);
									desktopText.verify();
									if (count && canAccessDurable(id))
										await desktopText.showPendingOperations?.(count, references);
								}
							: undefined,
					modelKey: selectedModel,
					modelKeys: binding.modelKeys,
					reasoningFor: binding.reasoningFor,
					skillReferences: !!interactiveSkills,
					annotation: annotations?.capture,
					verify: desktopText.verify,
				}
			: undefined,
		mobileApproval:
			mobile &&
			((family, scope) =>
				family === mobile.family && scope === pairing && !mobile.signal.aborted && canAccessDurable(family)
					? { tool: mobile.tool, signal: mobile.signal }
					: undefined),
		acceptsAgent(selection, scope) {
			if (batch) return isDeepStrictEqual(selection, batch.agent);
			if (selection.id !== scope.agentId || !selection.sessionConfiguration || !canAccessDurable(scope.family))
				return false;
			if (!automation && !isInteractive(scope.family)) return false;
			const scenario = conversation ? "conversation" : "project";
			const config = Object.fromEntries(
				Object.entries(selection.sessionConfiguration).filter(([, value]) => value !== undefined),
			);
			// 结构化 Skill 材料按轮另行签发，不在此启用全局资源发现、Team 或额外工具。
			return (
				Object.keys(selection).every((key) => key === "id" || key === "sessionConfiguration") &&
				isDeepStrictEqual(config, {
					sessionId: scope.family,
					scenario: automation && config.scenario === "automation" ? "automation" : scenario,
					agentMode: binding.modeFor(scope.family),
					enableBackgroundTasks: false,
					includeAgentSkills: false,
				})
			);
		},
		describeApproval(item, context) {
			if (item.revision !== revision) return undefined;
			if (dynamic) return dynamic.describe(item, context);
			if (desktopText?.workspace) {
				desktopText.verify();
				const file = workspaceApproval(cwd, item);
				if (!file || (file.edit && !desktopText.workspace.edit)) return;
				if (file.command) {
					if (
						!desktopText.workspace.command ||
						!desktopText.confirmOperation ||
						(file.background && !desktopText.workspace.command.background)
					)
						return;
					const detail = mainT(
						file.background ? "runtime.workspaceBackgroundApproval" : "runtime.workspaceCommandApproval",
						{ cwd, ...file.command },
					);
					return { confirm: (signal: AbortSignal) => desktopText.confirmOperation!(detail, signal) };
				}
				const resolvedTarget = join(cwd, file.path);
				return {
					toolName: file.toolName,
					capability: file.edit || file.content !== undefined ? "file.write" : "file.read",
					target: file.path,
					resolvedTarget,
					title: mainT("runtime.workspaceApproval"),
					message: file.edit
						? mainT("runtime.workspaceEdit", {
								path: resolvedTarget,
								oldText: JSON.stringify(file.edit.oldText),
								newText: JSON.stringify(file.edit.newText),
							})
						: file.content === undefined
							? mainT("runtime.workspaceRead", { path: resolvedTarget })
							: mainT("runtime.workspaceCreate", { path: resolvedTarget, content: file.content }),
				};
			}
			if (mcp && declaration && desktopText) {
				if (item.target !== declaration.target || !item.preview) return;
				try {
					desktopText.verify();
					const args: unknown = JSON.parse(item.preview);
					if (!mcpInput(declaration, args) || operationDigest(args) !== item.digest) return;
					const toolName = mcpName(declaration);
					return {
						toolName,
						capability: "network",
						target: toolName,
						resolvedTarget: mcp.url,
						title: mainT("runtime.mcpApproval"),
						message: mainT("runtime.mcpArguments", {
							tool: toolName,
							endpoint: mcp.url,
							args: JSON.stringify(args),
						}),
					};
				} catch {
					// 配置失效或参数无法解析时拒绝请求，不向页面转发原始错误或未核实正文。
					return undefined;
				}
			}
			if (item.preview !== undefined) return undefined;
			const output = binding.outputs.find(({ target }) => target === item.target);
			if (create && output) {
				return {
					...create,
					toolName: output.tool,
					capability: "file.write",
					target: output.file,
					resolvedTarget: join(cwd, output.file),
				};
			}
			const input = binding.inputs.find(({ target }) => target === item.target);
			if (!description || !input || item.digest !== operationDigest({})) return undefined;
			return {
				...description,
				toolName: input.tool,
				capability: "file.read",
				target: input.file,
				resolvedTarget: join(batch?.source ? batch.sourcePath : cwd, input.file),
			};
		},
		createDirectory: createDurableSessionDirectory,
		async prepareDirectory(create) {
			if ((await read<boolean>({ kind: "prepare", create })) !== true)
				throw new Error("Unverified Desktop session directory");
		},
		onUnavailable: desktopText?.projectFamilies ? reportDirectoryProblem : undefined,
		async listDurable(_, { activeFamilyPaths, ownershipOnly, onUnavailable }) {
			const request = { kind: "list", activeFamilyPaths: [...activeFamilyPaths], ownershipOnly };
			if (!onUnavailable) return read<DurableCatalogRow[]>(request);
			const { rows, problems } = await read<{
				rows: DurableCatalogRow[];
				problems: Parameters<typeof onUnavailable>[0][];
			}>({ ...request, reportUnavailable: true });
			for (const problem of problems) onUnavailable(problem);
			return rows;
		},
		readDurable: ({ id, path }, tail) => read({ kind: "history", id, path, tail }, id),
		readDurableWindow: ({ id, path }, window) => read({ kind: "window", id, path, window }, id),
		isDurableFamilyReserved: (_, id) => read({ kind: "reserved", id }),
		connect(interactions) {
			const background = desktopText?.workspace?.command?.background && managedCommandTasks(desktopText.verify);
			const handlers: DurableHandlers = { ...interactions, ...dynamic?.handlers, ...background?.handlers };
			if (desktopText?.autoCompaction)
				handlers["turn.compressionPolicy"] = (ref, context) => {
					const { family, connection } = context;
					const model = models.find((m) => `${m.provider}/${m.id}` === ref.modelKey);
					if (
						!model ||
						!connection ||
						group.hostConnection(family) !== connection ||
						ref.revision !== revision ||
						!isInteractive(family) ||
						!canAccessDurable(family)
					)
						throw new Error("Invalid project compaction binding");
					desktopText.verify();
					const settings = getDesktopRuntimeConfigurationService().readCompactionSettings();
					if (!settings.enabled) return {};
					// Pi 和产品都在用量严格超过阈值时触发，整数 token 比较须向下取整。
					const threshold = Math.floor(getCompactThreshold(model.contextWindow, settings));
					return {
						budget: {
							reserveTokens: model.contextWindow - threshold,
							keepRecentTokens: settings.keepRecentTokens,
						},
					};
				};
			if (desktopText?.productContext) {
				const confirm = manual && desktopText.confirmOperation;
				Object.assign(
					handlers,
					managedInteractions({
						verify: desktopText.verify,
						lease(family, version, kind) {
							const scope = binding.resolveScope(family);
							if (
								!scope ||
								version !== revision ||
								!canAccessDurable(family) ||
								!(kind === "child" ? binding.hasProductContext(family) : binding.hasPlanMode(family))
							)
								return;
							return AbortSignal.any([closing.signal, binding.leaseSignal(scope)]);
						},
						current: async (family, connection, ref) =>
							canAccessDurable(family) &&
							(await group.matchesTurn(family, connection, ref.turnId, ref.modelKey)),
						confirmChild: confirm
							? async (ref, signal) => {
									const model = models.find((m) => `${m.provider}/${m.id}` === ref.modelKey);
									if (!model?.maxTokens || Math.min(2048, model.maxTokens) !== ref.maxTokens) return false;
									return confirm(
										mainT(ref.prior ? "runtime.projectChildFollowUp" : "runtime.projectChildApproval", {
											...(ref.prior && { prior: JSON.stringify(ref.prior, null, 2) }),
											role: ref.role,
											model: ref.modelKey,
											endpoint: model.baseUrl,
											maxTokens: ref.maxTokens,
											summary: JSON.stringify(ref.summary),
											prompt: JSON.stringify(ref.prompt),
										}),
										signal,
									);
								}
							: undefined,
					}),
				);
			}
			if ((content || remote) && desktopText) {
				const authority: PageAuthority = {
					verify: desktopText.verify,
					signal: remote ? AbortSignal.any([closing.signal, binding.leaseSignal(binding.scope)]) : closing.signal,
					resolveScope: (family) => (canAccessDurable(family) ? binding.resolveScope(family) : undefined),
					resolveApproval: (item, allowed, epoch, family) => group.resolveApproval(item, allowed, epoch, family),
				};
				Object.assign(
					handlers,
					content
						? content.connect({
								...authority,
								version: content.version,
								model: { id: options.model.id, provider: options.model.provider },
							})
						: remote!.connect(authority),
				);
			}
			if (automation) handlers["turn.verify"] = automation.verify;
			if (knowledge)
				handlers["turn.verify"] = (ref, context) =>
					context.connection &&
					group.hostConnection(context.family) === context.connection &&
					canAccessDurable(context.family) &&
					ref.revision === revision
						? knowledge.verify(ref, context)
						: { accepted: false };
			if (interactiveSkills)
				handlers["turn.resolve"] = async (ref, context) => {
					const { family, connection } = context;
					const current = () =>
						isInteractive(family) &&
						canAccessDurable(family) &&
						group.hostConnection(family) === connection &&
						!context.signal.aborted;
					const scope = binding.resolveScope(family);
					if (!scope || !connection || ref.revision !== revision || !current())
						throw new Error("Invalid Skill scope");
					const signal = AbortSignal.any([closing.signal, context.signal, binding.leaseSignal(scope)]);
					const matches = (await interactiveSkills(family, ref.name, signal)).filter(
						(skill) => skill.name === ref.name,
					);
					if (matches.length !== 1) throw new Error("Missing or ambiguous Skill");
					const selected = matches[0];
					const { injection, contribution, body } = captureSkillPrompt(selected);
					const material = progressiveTools
						? {
								injection,
								activate: selectSkillTools(
									selected,
									body,
									[...binding.inputs, ...binding.outputs].map((item) => item.tool),
								),
							}
						: { injection };
					if (!current()) throw new Error("Skill binding retired");
					if (submit && submit.family === family && submit.name === ref.name) {
						if (!contribution || !ref.promptDigest || skillDigest(selected) !== submit.digest)
							throw new Error("Skill Hook version unavailable");
						return { ...material, submit: submit.digest };
					}
					if (contribution) throw new Error("Missing Hook authorization");
					return material;
				};
			const group = createDurableProcesses({
				storageFamily: binding.storageFamily,
				scope: binding.scope,
				resolveScope: binding.resolveScope,
				leaseSignal: binding.leaseSignal,
				sessionExtensions: ({ family }) =>
					binding.hasProductContext(family) && canAccessDurable(family)
						? projectControlContract(!!manual, binding.hasPlanMode(family))
						: undefined,
				host: { entry: join(entries, "text-host.mjs"), args: binding.args },
				worker: { entry: join(entries, "text-worker.mjs"), args: binding.args },
				workerCount: options.workerCount,
				workerInput: binding.workerInput,
				hostInput: binding.hostInput,
				interactions: handlers,
			});
			connections = group;
			const backend =
				(mcp || content || remote || dynamic || desktopText?.workspace) && desktopText?.confirmCancellation
					? withMcpRecovery(
							group,
							desktopText.confirmCancellation,
							desktopText.verify,
							desktopText.workspace ? desktopText.confirmInterruptedTool : undefined,
						)
					: group.backend;
			return {
				...group,
				backend: background ? background.wrap(backend, group) : backend,
				activeFamilies: background
					? () =>
							group.activeFamilies().map((family) => ({
								...family,
								canHandoff: () =>
									family.canHandoff() && background.canHandoff(group.hostConnection(family.activeId)),
							}))
					: group.activeFamilies,
				async resolveApproval(item, allowed, epoch, family) {
					if ((mcp || desktopText?.workspace || dynamic) && desktopText && allowed) {
						try {
							desktopText.verify();
						} catch {
							// 审批期间配置可能被禁用，向原 Host 明确回送拒绝。
							allowed = false;
						}
					}
					return group.resolveApproval(item, allowed, epoch, family);
				},
				async close() {
					closing.abort();
					await Promise.all([reader.drain(), annotations?.drain()]);
					try {
						await group.close();
					} finally {
						await dynamic?.close();
					}
				},
			};
		},
	};
}
