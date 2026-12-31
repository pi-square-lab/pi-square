import {
	type Context,
	type SimpleStreamOptions,
	type StreamFunction,
	streamSimple,
	streamSimpleOpenAIResponses,
} from "@pi-square/ai";
import { CODING_AGENT_KNOWLEDGE_TEXT_GUIDE } from "@pi-square/coding-agent/composition";
import { hostModelHandlers, readDurableHostInput, serveDurableHost } from "@pi-square/runtime-node/durable";
import { createModelNetwork } from "@pi-square/runtime-node/host";
import { listBoundDurableSessions, prepareDurableDirectory } from "@pi-square/runtime-pi-durable";
import { z } from "zod";
import { knowledgePlan } from "./knowledge-plan.js";
import { assertChildTool, managedChildren } from "./managed-children.js";
import { managedPageOperation } from "./managed-content.js";
import { isDynamicConnection, managedDynamic } from "./managed-dynamic.js";
import { managedFiles, managedWorkspace } from "./managed-files.js";
import { managedIm } from "./managed-im.js";
import { managedKnowledge } from "./managed-knowledge.js";
import { managedMcp } from "./managed-mcp.js";
import { managedScope } from "./managed-scope.js";
import { managedSubmitHook, submitBinding } from "./managed-submit-hook.js";
import { managedTurn } from "./managed-turn.js";
import { mcpGrant } from "./mcp-binding.js";
import { projectRequestHeaders } from "./project-headers.js";
import { interactionRelay } from "./project-interactions.js";
import { reasoningPolicy } from "./project-reasoning.js";
import {
	assertTextContext,
	fileHookGrant,
	permitsManualChildren,
	permitsPluginEffects,
	projectInputs,
	projectMode,
	projectOutputs,
	readBatchMaterials,
	serviceTarget,
	textScope,
} from "./text-binding.js";
import { workspaceCommandSchema } from "./workspace-command.js";

const serviceInput = z.strictObject({
	baseUrl: z.string().refine((value) => {
		const url = URL.parse(value);
		return (
			!!url &&
			!url.username &&
			!url.password &&
			!url.search &&
			!url.hash &&
			(url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "127.0.0.1"))
		);
	}),
	apiKey: z
		.string()
		.trim()
		.min(1)
		.refine((value) => !/^\*+$/.test(value)),
});
const inputSchema = z.strictObject({
	...serviceInput.shape,
	service: serviceInput.optional(),
	productMaterials: z.string().min(1).optional(),
	singleDispatch: z.literal(true).optional(),
	knowledge: knowledgePlan.optional(),
	imProvision: z.boolean().optional(),
	pageProvision: z.boolean().optional(),
	workspaceProvision: z.boolean().optional(),
	command: workspaceCommandSchema.optional(),
	commandTempRoot: z.string().min(1).optional(),
	dynamicProvision: z.boolean().optional(),
	mcp: mcpGrant.optional(),
	submit: submitBinding.optional(),
	toolHooks: fileHookGrant.optional(),
	provider: z.string().min(1),
	modelId: z.string().min(1),
	projectRead: z
		.strictObject({ files: projectInputs, sourceRoot: z.string().min(1).optional(), provision: z.boolean() })
		.optional(),
	projectCreate: z.strictObject({ files: projectOutputs, provision: z.boolean() }).optional(),
	headers: z.record(z.string(), z.string()).optional(),
	projectHeaders: z.unknown().transform(projectRequestHeaders).optional(),
	useProxy: z.boolean().optional(),
	proxy: z
		.strictObject({
			enabled: z.boolean(),
			protocol: z.enum(["http", "https"]),
			host: z.string(),
			port: z.number().int(),
			username: z.string().optional(),
			password: z.string().optional(),
		})
		.optional(),
	env: z.strictObject({
		http_proxy: z.string().optional(),
		https_proxy: z.string().optional(),
		no_proxy: z.string().optional(),
	}),
});

async function hostBinding() {
	const bytes = await readDurableHostInput();
	try {
		return inputSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
	} catch {
		// JSON/Zod 的错误可含输入片段，不能沿启动错误返回。
		throw new Error("Invalid managed model binding");
	} finally {
		bytes.fill(0);
	}
}

/** 单轮文本预检的预算归整个 Host，而非某次可重建的 Worker 绑定。 */
export async function run() {
	let issued = false;
	return serve(managedScope("host"), (context) => {
		const user = context.messages[0];
		if (
			issued ||
			context.messages.length !== 1 ||
			user?.role !== "user" ||
			(typeof user.content === "string"
				? user.content !== "Reply with OK only."
				: user.content.length !== 1 ||
					user.content[0]?.type !== "text" ||
					user.content[0].text !== "Reply with OK only.")
		)
			throw new Error("Managed model request refused");
		issued = true;
	});
}

export async function runText() {
	return serve(textScope("host"));
}

async function serve(
	binding: ReturnType<typeof managedScope> | ReturnType<typeof textScope>,
	checkBudget?: (context: Context) => void,
) {
	const { scope, model } = binding;
	const input = await hostBinding();
	let dispatched = false;
	if (input.provider !== model.provider || input.modelId !== model.id)
		throw new Error("Managed model identity mismatch");
	const text = "readTargets" in binding ? binding : undefined;
	if (
		input.projectHeaders &&
		(!text?.desktopText ||
			!text.projectFamilies ||
			input.headers ||
			input.singleDispatch ||
			input.imProvision !== undefined)
	)
		throw new Error("Unexpected project headers");
	const service = input.service;
	const candidate = text?.additionalModels?.find((m) => m.provider !== model.provider);
	if (
		!!service !== !!text?.service ||
		(service &&
			(!candidate ||
				input.headers ||
				serviceTarget({ ...candidate, baseUrl: service.baseUrl }) !== text?.service?.target))
	)
		throw new Error("Managed service identity mismatch");
	if (!!text?.productDigest !== !!input.productMaterials) throw new Error("Project permission mismatch");
	const materials =
		text && input.productMaterials ? readBatchMaterials(text, Buffer.from(input.productMaterials)) : undefined;
	if (
		(!text && (input.projectRead || input.projectCreate)) ||
		(input.projectRead && Boolean(input.projectRead.sourceRoot) !== Boolean(text?.instructionDigest)) ||
		(input.projectCreate && (input.singleDispatch || input.headers))
	)
		throw new Error("Unexpected project file binding");
	if (input.submit && (!text || text.instructionDigest || input.singleDispatch))
		throw new Error("Unexpected Hook binding");
	if (input.toolHooks && (!text || text.instructionDigest || input.singleDispatch))
		throw new Error("Invalid tool Hook profile");
	if (
		!!text?.knowledgeDigest !== !!input.knowledge ||
		(input.knowledge &&
			(input.submit ||
				input.toolHooks ||
				input.projectRead ||
				input.projectCreate ||
				input.singleDispatch ||
				input.headers))
	)
		throw new Error("Invalid knowledge capabilities");
	if (
		!!text?.workspaceCommand !== !!input.command ||
		!!input.command !== !!input.commandTempRoot ||
		!!text?.dynamic !== (input.dynamicProvision !== undefined) ||
		!!text?.workspaceDigest !== (input.workspaceProvision !== undefined) ||
		(input.workspaceProvision !== undefined &&
			(input.singleDispatch ||
				input.headers ||
				input.projectRead ||
				input.projectCreate ||
				input.mcp ||
				input.knowledge ||
				input.submit ||
				input.toolHooks ||
				input.imProvision !== undefined ||
				input.pageProvision !== undefined))
	)
		throw new Error("Invalid workspace scope");
	if (
		!!text?.mcpTarget !== !!input.mcp ||
		(input.mcp &&
			(input.singleDispatch ||
				input.headers ||
				input.projectCreate ||
				input.projectRead ||
				input.knowledge ||
				input.submit ||
				input.toolHooks))
	)
		throw new Error("Invalid MCP scope");
	if (
		!!text?.imTarget !== (input.imProvision !== undefined) ||
		(text?.imTarget &&
			(input.projectRead ||
				input.projectCreate ||
				input.submit ||
				input.toolHooks ||
				input.singleDispatch ||
				input.headers))
	)
		throw new Error("Invalid IM capabilities");
	if (
		!!(text?.contentTarget || text?.remoteTarget) !== (input.pageProvision !== undefined) ||
		(input.pageProvision !== undefined &&
			(input.singleDispatch ||
				input.headers ||
				input.projectRead ||
				input.projectCreate ||
				input.mcp ||
				input.knowledge ||
				input.submit ||
				input.toolHooks ||
				input.imProvision !== undefined))
	)
		throw new Error("Invalid page operation binding");
	// 只有控制端可以首次登记空根。进程换代、原有目录丢失或根被替换时不可补建收据。
	if (text) await prepareDurableDirectory(text.directory, false);
	const knowledge = text && input.knowledge && (await managedKnowledge(text, input.knowledge));
	async function bindOperations() {
		if (!text) return;
		if (text.projectFamilies && (input.workspaceProvision || input.dynamicProvision)) {
			// 旧清单无法枚举按需分配的身份。即使收据和标记同时丢失，也不能把重开当成首次授权。
			const owners = await listBoundDurableSessions(text.directory, text.scope, { ownershipOnly: true });
			if (owners.some((row) => row.bound)) throw new Error("Cannot reprovision project receipts");
		}
		if (input.workspaceProvision !== undefined)
			return managedWorkspace(text, input.workspaceProvision, input.command, input.commandTempRoot);
		if (input.dynamicProvision !== undefined)
			return managedDynamic(
				text,
				input.dynamicProvision,
				text.dynamic === "plugin" && permitsPluginEffects(materials),
			);
		if (input.pageProvision !== undefined) return managedPageOperation(text, input.pageProvision);
		if (input.imProvision !== undefined) return managedIm(text, input.imProvision);
		if (input.mcp) return managedMcp(text, input.mcp);
		return managedFiles(text, input.projectRead, input.projectCreate, input.toolHooks);
	}
	const project = await bindOperations();
	const hooks = input.submit && text && managedSubmitHook(text, input.submit, !!project);
	const network = createModelNetwork({ proxy: input.proxy, env: input.env, useProxy: () => input.useProxy });
	const bound = { ...model, baseUrl: input.baseUrl, headers: input.headers };
	const dispatch: StreamFunction = (selected, context, options) => {
		const level = options && "reasoning" in options ? options.reasoning : undefined;
		const policy = reasoningPolicy(selected);
		if (
			level !== undefined
				? typeof level !== "string" || !policy?.levels.includes(level)
				: policy && !policy.levels.includes("off")
		)
			throw new Error("Unexpected managed reasoning");
		const transport = network.fetchFor(selected.provider);
		// 跨服务时连主模型的目录也必须没有头；仅在 Host 完成选路后为主服务构造请求选项。
		const primary = selected.provider === model.provider && selected.baseUrl === input.baseUrl;
		const authorized: SimpleStreamOptions = {
			...options,
			...(primary && input.projectHeaders && { headers: { ...input.projectHeaders } }),
			maxTokens: options?.maxTokens ?? selected.maxTokens,
			cacheRetention: "none",
			maxRetries: 0,
			fetch: (target, init) => transport(target, { ...init, redirect: "error" }),
		};
		return bound.api === "openai-responses"
			? streamSimpleOpenAIResponses({ ...selected, api: bound.api }, context, authorized)
			: streamSimple(selected, context, authorized);
	};
	serveDurableHost(scope, {
		resolveScope: "resolveScope" in binding ? binding.resolveScope : undefined,
		...project?.approvals,
		attach(epoch, control, worker, session) {
			const hook = hooks?.attach(epoch, control, session);
			// 窗口与 Batch 都带工作模式指令，但仅无工具的项目窗口允许 Scheduler 领取单轮。
			const turn =
				text && !text.imTarget && (!text.instructionDigest || (text.desktopText && !project))
					? managedTurn(control, session.revision, hook)
					: undefined;
			// 文件和逐轮工具项目仅可解析单独确认的 Skill，不能领取无人值守任务。
			const resources =
				text?.workspaceDigest || (text?.dynamic && projectMode(text, session.family)?.historyTree)
					? { "turn.resource": managedTurn(control, session.revision).handlers["turn.resource"] }
					: undefined;
			const files = knowledge
				? knowledge(epoch, control, session, turn!)
				: project?.attach(epoch, control, session, turn);
			const children =
				permitsManualChildren(materials) && projectMode(text, session.family)?.historyTree
					? managedChildren(control, session.revision, dispatch)
					: undefined;
			const interactions =
				text?.productDigest && projectMode(text, session.family)?.planMode
					? interactionRelay(control, session.revision)
					: undefined;
			async function credential(signal: AbortSignal, key: string) {
				if (knowledge && !turn?.capture()) throw new Error("Knowledge round not active");
				await turn?.verifyModel();
				signal.throwIfAborted();
				return key;
			}
			const handlers = hostModelHandlers(worker, {
				childStream: children?.childStream,
				model: bound,
				additionalServices:
					service && candidate
						? [
								{
									model: { ...candidate, baseUrl: service.baseUrl },
									resolveCredential: (signal) => credential(signal, service.apiKey),
								},
							]
						: undefined,
				additionalModels: text?.additionalModels
					?.filter((m) => m.provider === model.provider)
					.map((candidate) => ({
						...candidate,
						baseUrl: input.baseUrl,
						headers: input.headers,
					})),
				authorized: () => !control.signal.aborted,
				revoked: control.signal,
				resolveCredential: (signal) => credential(signal, input.apiKey),
				stream(selected, context, options) {
					assertChildTool(context, !!children);
					const dynamic = isDynamicConnection(files) ? files : undefined;
					const projection = assertTextContext(
						context,
						text,
						CODING_AGENT_KNOWLEDGE_TEXT_GUIDE,
						dynamic?.surface(),
						session.family,
						materials,
						selected,
						dynamic?.frame(),
					);
					checkBudget?.(context);
					dynamic?.offer(context.tools?.map((tool) => tool.name) ?? []);
					if (input.singleDispatch && dispatched) throw new Error("Managed request limit reached");
					dispatched = true;
					const stream = dispatch(selected, context, options);
					if (projection) {
						// 只捕获发出这一帧时的目录；迟到响应不能改变下一轮的上限。
						void stream.result().then(
							(answer) => {
								if (
									options?.signal?.aborted ||
									answer.stopReason === "error" ||
									answer.stopReason === "aborted"
								)
									return;
								for (const block of answer.content) {
									if (block.type === "toolCall" && block.name === projection.search?.name)
										projection.observeSearch(block.arguments);
								}
							},
							() => {
								/* 模型传输负责报告流错误；不加载任何工具。 */
							},
						);
					}
					return stream;
				},
			});
			return {
				handlers: {
					...handlers,
					...children?.handlers,
					...(text?.autoCompaction &&
						projectMode(text, session.family)?.historyTree && {
							"turn.compression": (ref, context) => {
								if (ref.revision !== session.revision) throw new Error("Unbound compaction policy");
								return control.request("turn.compressionPolicy", ref, { deadline: context.deadline });
							},
						}),
					...interactions,
					...(!knowledge && turn?.handlers),
					...resources,
					...files?.handlers,
				},
				async close() {
					try {
						await hook?.close();
					} finally {
						await files?.close();
					}
				},
			};
		},
		dispose: () => network.dispose(),
	});
}
