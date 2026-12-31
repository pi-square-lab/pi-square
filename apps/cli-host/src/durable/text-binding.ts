import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { type Api, type Context, getModelReasoningPreset, type Model, type ProxyConfig, Type } from "@pi-square/ai";
import {
	buildSystemPromptDraft,
	compileSystemPromptDraft,
	createTurnToolDisclosure,
} from "@pi-square/coding-agent/model-context";
import { isGoalInstruction, renderPlanModeInstructions } from "@pi-square/coding-agent/session-extensions";
import type { RuntimeToolDefinition } from "@pi-square/runtime-core/kernel";
import type { DurableProcessScope, DurableReply } from "@pi-square/runtime-node/durable";
import { z } from "zod";
import { assertCliStorageRoot, isRetiredPathSegment } from "../storage-root.js";
import { type KnowledgePlan, knowledgeNames, knowledgePlan, knowledgeVersion } from "./knowledge-plan.js";
import { declareMcp, type McpGrant, mcpDeclaration, mcpGrant, mcpName } from "./mcp-binding.js";
import { issueProjectFamily, projectBranch, projectFamily } from "./project-family.js";
import { projectRequestHeaders } from "./project-headers.js";
import { projectReasoning, reasoningPolicy, replayableThought, replayableToolSignature } from "./project-reasoning.js";
import type { ProjectToolSurface } from "./project-tool-surface.js";
import {
	backgroundCommandTool,
	boundFileDigest,
	commandTool,
	editTool,
	workspaceIdentity,
	workspaceTools,
} from "./workspace-tools.js";

export { type KnowledgePlan, knowledgeNames, knowledgeTarget, knowledgeVersion } from "./knowledge-plan.js";
export { declareMcp, discoverMcp, type McpGrant, mcpEndpoint, mcpInput, mcpName } from "./mcp-binding.js";
export { projectImages } from "./project-attachments.js";
export { projectRequestHeaders } from "./project-headers.js";
export { boundFileDigest, workspaceApproval, workspacePath } from "./workspace-tools.js";

const id = z
	.string()
	.max(128)
	.regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/);
const path = z.string().refine((p) => isAbsolute(p) && resolve(p) === p);
export const projectFile = z
	.string()
	.max(128)
	.regex(/^[\p{L}\p{N}_-][\p{L}\p{N}_. -]*[\p{L}\p{N}_-]$/u)
	.refine((v) => !isRetiredPathSegment(v) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(v));
export const projectOutput = projectFile.refine(
	(file) => /^[\p{L}\p{Nd}_-][\p{L}\p{Nd}_ -]*\.(?:txt|md)$/iu.test(file) && !file.includes(" ."),
);
const maxFiles = 8;
export const remoteTool = "list_remote_project";
// 子进程只识别受限的远程项目主键，不解析连接配置或访问本机同名路径。
const remoteRoot = z
	.string()
	.max(2048)
	.refine((value) => {
		if (!value.startsWith("ssh://") || value.includes("\\") || /\p{Cc}/u.test(value)) return false;
		const [host, ...parts] = value.slice(6).split("/");
		return (
			/^[A-Za-z0-9._-]+$/.test(host) && parts.length > 0 && parts.every((p) => p !== "" && p !== "." && p !== "..")
		);
	});
export function remoteTarget(cwd: string) {
	return `page:remote:${hash([remoteTool, remoteRoot.parse(cwd)])}`;
}
export const contentSummary = { operation: "inspect", input: { view: "summary" } } as const;
export const contentTool = "content_creation_execute";
export function contentTarget(version: string) {
	return `page:content:${hash([version, contentTool, contentSummary])}`;
}
const canonicalFile = (name: string) => name.normalize().toLowerCase();
const distinct = (files: string[]) => new Set(files.map(canonicalFile)).size === files.length;
export const projectOutputs = z.array(projectOutput).min(1).max(maxFiles).refine(distinct);
export const projectInputs = z.array(projectFile).min(1).max(maxFiles).refine(distinct);
const projectReading = z.strictObject({ file: projectFile, provision: z.boolean() });
const batchReading = z.union([
	projectReading.extend({ root: path }),
	z.strictObject({ root: path, files: projectInputs, provision: z.boolean() }),
]);
export type BatchSource = { readonly provision: boolean } & (
	| { readonly file: string }
	| { readonly files: readonly string[] }
);
const projectCreation = z.union([
	z.strictObject({ file: projectOutput, provision: z.boolean() }),
	z.strictObject({ files: projectOutputs, provision: z.boolean() }),
]);

// 序号绑定目标，不向模型暴露文件名；首个工具继续使用原单文件名称和合同。
export function inputTool(index: number) {
	return index === 0 ? "read_project_file" : `read_project_file_${index + 1}`;
}
export function outputTool(index: number) {
	return index === 0 ? "create_project_file" : `create_project_file_${index + 1}`;
}

export const projectContent = z.strictObject({
	content: z
		.string()
		.min(1)
		.refine(
			(text) => !text.includes("\0") && Buffer.byteLength(text) <= 16384 && Buffer.from(text).toString() === text,
		),
});

export function projectCreateTarget(cwd: string, file: string) {
	return `file:create:${boundFileDigest(cwd, file)}`;
}
function outside(root: string, candidate: string) {
	const child = relative(root, candidate);
	return child === ".." || child.startsWith(`..${sep}`) || isAbsolute(child);
}
export function projectReadTarget(cwd: string, directory: string, file: string, source?: string) {
	if (source === undefined) return `file:read:${hash([cwd, file])}`;
	// 批次源材料不能与任务写入区、会话目录互相包含。源目录替换后必须重新签发。
	if (
		!path.safeParse(source).success ||
		[cwd, directory].some((root) => !outside(root, source) || !outside(source, root))
	)
		throw new Error("Invalid batch source root");
	return `file:read:${boundFileDigest(source, file)}`;
}
function hash(data: unknown) {
	return createHash("sha256").update(JSON.stringify(data)).digest("hex");
}
// 仅为请求标识，不是授权；Host 还须由受信控制端在当前连接上核验实际 Turn。
const automationInput = z.strictObject({
	messageId: id,
	modelKey: z.string().min(1),
	text: z.string().min(1),
	metadata: z.strictObject({ unattended: z.literal(true), automationTaskId: id }),
});
export function automationIdentity(input: unknown) {
	const result = automationInput.safeParse(input);
	if (!result.success) return undefined;
	const { text, messageId, modelKey, metadata } = result.data;
	return {
		messageId,
		modelKey,
		digest: hash(["automation-v1", messageId, metadata.automationTaskId, modelKey, text]),
	};
}

const price = z.number().nonnegative();
const rates = z.strictObject({ input: price, output: price, cacheRead: price, cacheWrite: price });
const completionApi = z.enum(["openai-completions", "openai-completions-deepseek"]);
type TextApi = "openai-responses" | z.infer<typeof completionApi>;
export function isProjectTextApi(value: unknown): value is TextApi {
	return value === "openai-responses" || completionApi.safeParse(value).success;
}
// 只传影响请求格式的选项。路由、凭据、Headers 和网关不属于模型目录。
const compat = z.strictObject({
	supportsStore: z.boolean().optional(),
	supportsDeveloperRole: z.boolean().optional(),
	supportsReasoningEffort: z.boolean().optional(),
	supportsUsageInStreaming: z.boolean().optional(),
	maxTokensField: z.enum(["max_tokens", "max_completion_tokens"]).optional(),
	requiresToolResultName: z.boolean().optional(),
	requiresAssistantAfterToolResult: z.boolean().optional(),
	requiresThinkingAsText: z.boolean().optional(),
	requiresMistralToolIds: z.boolean().optional(),
	thinkingFormat: z.enum(["openai", "zai", "qwen", "nvidia", "deepseek"]).optional(),
	supportsStrictMode: z.boolean().optional(),
});
const modelOption = z
	.strictObject({
		id,
		cost: rates,
		compat: compat.optional(),
		reasoning: projectReasoning.optional(),
		contextWindow: z.number().int().positive(),
		maxTokens: z.number().int().positive(),
	})
	.refine((m) => m.maxTokens < m.contextWindow);

// 原同服务备选不能隐式获得另一个账号的授权。
export function projectModelOption(base: Model<Api>, candidate: Model<Api>) {
	if (
		base.provider !== candidate.provider ||
		base.api !== candidate.api ||
		base.baseUrl !== candidate.baseUrl ||
		base.id === candidate.id ||
		!isTextModel(candidate, true) ||
		candidate.provider.length + candidate.id.length >= 256
	)
		return;
	return modelTerms(candidate);
}

export function projectServiceOption(base: Model<Api>, candidate: Model<Api>) {
	if (
		base.api !== candidate.api ||
		base.provider === candidate.provider ||
		!isTextModel(base) ||
		!isTextModel(candidate) ||
		!id.safeParse(candidate.provider).success ||
		candidate.provider.length + candidate.id.length >= 256
	)
		return;
	const model = modelTerms(candidate);
	if (model) return { provider: candidate.provider, model, target: serviceTarget(candidate) };
}

export function serviceTarget({ provider, id, baseUrl }: Pick<Model<Api>, "provider" | "id" | "baseUrl">) {
	return hash(["service-v1", provider, id, baseUrl]);
}

function modelTerms(candidate: Model<Api>) {
	const { id, cost, contextWindow, maxTokens } = candidate;
	let reasoning: ReturnType<typeof reasoningPolicy>;
	try {
		reasoning = reasoningPolicy(candidate);
	} catch {
		// 不可安全回放的备选不参与授权；不影响原模型和已有范围。
		return;
	}
	return modelOption.safeParse({
		id,
		cost,
		contextWindow,
		maxTokens,
		...(candidate.api !== "openai-responses" && { compat: candidate.compat }),
		...(reasoning && { reasoning }),
	}).data;
}
const skillPrompt = z.strictObject({
	// 发现器对旧名称仅告警。这里验证可无损嵌入技能块的引用，大小由整个私有信封约束。
	name: z
		.string()
		.min(1)
		.refine((name) => name.trim() === name && !/["<>\r\n]/.test(name)),
	injection: z.string().min(1),
});
export const interactiveSkillInput = z.strictObject({
	text: z.string().refine((text) => !text.startsWith("/skill:")),
	messageId: z.string().min(1).max(256).optional(),
	promptRef: z.strictObject({ kind: z.literal("skill"), name: skillPrompt.shape.name }),
});
export function skillSnapshotId(name: string, injection: string, submit?: string) {
	return `skill:${hash(["interactive-skill-v1", name, injection, ...(submit ? [submit] : [])])}`;
}
export const submitGrant = z.strictObject({
	family: id,
	name: skillPrompt.shape.name,
	baseDir: path,
	program: z
		.string()
		.min(1)
		.max(8192)
		.refine((s) => !s.includes("\0")),
	digest: z.string().regex(/^[a-f0-9]{64}$/),
	provision: z.boolean(),
});
export const fileHookGrant = z
	.strictObject({
		tool: z.enum(["create_project_file", "read_project_file"]),
		PreToolUse: submitGrant.shape.program.optional(),
		PostToolUse: submitGrant.shape.program.optional(),
		PostToolUseFailure: submitGrant.shape.program.optional(),
	})
	.refine((hooks) => !!(hooks.PreToolUse || hooks.PostToolUse || hooks.PostToolUseFailure));
export type FileHookGrant = z.infer<typeof fileHookGrant>;
export function fileHookVersion(cwd: string, hooks: FileHookGrant) {
	return hash([hooks, boundFileDigest(cwd, "file-hooks")]);
}
export function submitArgs(program: string) {
	return ["--permission", "-e", program];
}
const batchEnvelope = z.strictObject({ instructions: z.string().min(1), skill: skillPrompt });
const productContextSchema = z.strictObject({
	manualChildren: z.literal(true).optional(),
	pluginEffects: z.literal(true).optional(),
	instructions: z
		.string()
		.refine((v) => !v.includes("\0") && Buffer.byteLength(v) <= 32768)
		.optional(),
});
const modeMaterials = z.strictObject({
	imageCacheRoot: path.optional(),
	instructions: z.string().min(1),
	codingInstructions: z.string().min(1),
	productContext: productContextSchema.optional(),
});
const descriptor = z
	.strictObject({
		cwd: z.union([path, remoteRoot]),
		remoteTarget: z
			.string()
			.regex(/^page:remote:[a-f0-9]{64}$/)
			.optional(),
		directory: path,
		subject: id,
		agentId: id,
		revision: id,
		families: z.array(id).min(1).max(32),
		cliText: z.literal(true).optional(),
		desktopText: z.literal(true).optional(),
		projectFamilies: z.literal(true).optional(),
		productForks: z.literal(true).optional(),
		autoCompaction: z.literal(true).optional(),
		productDigest: z
			.string()
			.regex(/^[a-f0-9]{64}$/)
			.optional(),
		codingDigest: z
			.string()
			.regex(/^[a-f0-9]{64}$/)
			.optional(),
		workspaceEdit: z.literal(true).optional(),
		workspaceCommand: z.literal(true).optional(),
		workspaceBackground: z.literal(true).optional(),
		dynamic: z.enum(["plugin", "mcp"]).optional(),
		workspaceDigest: z
			.string()
			.regex(/^[a-f0-9]{64}$/)
			.optional(),
		imTarget: z
			.string()
			.regex(/^im:attachment:[a-f0-9]{64}$/)
			.optional(),
		contentTarget: z
			.string()
			.regex(/^page:content:[a-f0-9]{64}$/)
			.optional(),
		mcpTarget: mcpDeclaration.shape.target.optional(),
		mcpName: id.optional(),
		mcpDigest: z
			.string()
			.regex(/^[a-f0-9]{64}$/)
			.optional(),
		knowledgeDigest: z
			.string()
			.regex(/^[a-f0-9]{64}$/)
			.optional(),
		progressiveTools: z.literal(true).optional(),
		fileHookTool: fileHookGrant.shape.tool.optional(),
		fileHookDigest: z
			.string()
			.regex(/^[a-f0-9]{64}$/)
			.optional(),
		provider: id,
		modelId: id,
		completionApi: completionApi.optional(),
		reasoning: projectReasoning.optional(),
		compat: compat.optional(),
		additionalModels: z.array(modelOption).min(1).max(32).optional(),
		service: z
			.strictObject({ provider: id, model: modelOption, target: z.string().regex(/^[a-f0-9]{64}$/) })
			.optional(),
		cost: rates,
		batchDigest: z
			.string()
			.regex(/^[a-f0-9]{64}$/)
			.optional(),
		instructionDigest: z
			.string()
			.regex(/^[a-f0-9]{64}$/)
			.optional(),
		createTargets: z.array(z.string().regex(/^file:create:[a-f0-9]{64}$/)).max(maxFiles),
		readTargets: z.array(z.string().regex(/^file:read:[a-f0-9]{64}$/)).max(maxFiles),
		contextWindow: z.number().int().positive(),
		maxTokens: z.number().int().positive(),
	})
	.refine(
		(d) =>
			d.maxTokens < d.contextWindow &&
			(!d.autoCompaction || !!d.projectFamilies) &&
			(!d.service ||
				(!!d.projectFamilies &&
					d.service.provider !== d.provider &&
					d.service.provider.length + d.service.model.id.length < 256 &&
					!d.reasoning &&
					!d.additionalModels?.some((m) => m.reasoning) &&
					!d.service.model.reasoning &&
					(!!d.completionApi || !d.service.model.compat))) &&
			(!d.cliText ||
				(d.families.length === 1 &&
					!d.desktopText &&
					!d.instructionDigest &&
					!d.knowledgeDigest &&
					!d.additionalModels &&
					!d.imTarget &&
					!d.dynamic &&
					!d.createTargets.length &&
					!d.readTargets.length)) &&
			(!d.completionApi || !!d.projectFamilies || !!d.cliText) &&
			((!d.reasoning && !d.additionalModels?.some((m) => m.reasoning)) || !!d.projectFamilies || !!d.cliText) &&
			(!!d.completionApi || (!d.compat && !d.additionalModels?.some((m) => m.compat))) &&
			(!d.additionalModels ||
				((d.projectFamilies || d.workspaceDigest) &&
					d.additionalModels.every((m) => d.provider.length + m.id.length < 256) &&
					new Set([d.modelId, ...d.additionalModels.map((m) => m.id)]).size === d.additionalModels.length + 1)) &&
			(d.remoteTarget
				? !!d.desktopText &&
					remoteRoot.safeParse(d.cwd).success &&
					d.remoteTarget === remoteTarget(d.cwd) &&
					!d.contentTarget &&
					!d.mcpTarget
				: !d.cwd.startsWith("ssh://")) &&
			(!d.contentTarget || (!!d.desktopText && !d.mcpTarget)) &&
			(!d.dynamic ||
				(!!d.desktopText && !d.workspaceDigest && !d.remoteTarget && !d.contentTarget && !d.mcpTarget)) &&
			(!d.workspaceCommand || !!d.workspaceDigest) &&
			(!d.workspaceBackground || (!!d.workspaceCommand && !!d.projectFamilies)) &&
			(!d.workspaceEdit || !!d.workspaceDigest) &&
			(!d.workspaceDigest || (!!d.desktopText && !d.remoteTarget && !d.contentTarget && !d.mcpTarget)) &&
			(!d.productDigest || !!d.codingDigest) &&
			(!d.productForks || !!d.productDigest) &&
			(!d.codingDigest || !!d.projectFamilies) &&
			(!d.projectFamilies || (!!d.desktopText && !d.remoteTarget && !d.contentTarget && !d.mcpTarget)) &&
			(!d.imTarget ||
				(d.families.length === 1 &&
					!d.instructionDigest &&
					!d.knowledgeDigest &&
					!d.fileHookDigest &&
					!d.createTargets.length &&
					!d.readTargets.length)) &&
			((!d.mcpTarget && !d.mcpDigest && !d.mcpName) ||
				(!!d.desktopText && !!d.mcpTarget && !!d.mcpName && !!d.mcpDigest)) &&
			(!d.desktopText ||
				(!!d.instructionDigest && !d.batchDigest && !d.readTargets.length && !d.createTargets.length)) &&
			(!d.knowledgeDigest ||
				(!d.instructionDigest && !d.readTargets.length && !d.createTargets.length && !d.fileHookDigest)) &&
			!!d.fileHookDigest === !!d.fileHookTool &&
			(!d.fileHookDigest || (!d.instructionDigest && d.families.length === 1)) &&
			(!d.progressiveTools || (!d.instructionDigest && d.readTargets.length + d.createTargets.length > 0)) &&
			d.provider.length + d.modelId.length < 256 &&
			new Set(d.families).size === d.families.length &&
			new Set(d.createTargets).size === d.createTargets.length &&
			new Set(d.readTargets).size === d.readTargets.length &&
			((d.createTargets.length <= 1 && d.readTargets.length <= 1) || !!d.instructionDigest),
	);

export interface CliTextOptions {
	readonly executionMode: "sandbox";
	readonly directory: string;
	readonly entries: string;
	readonly scope: DurableProcessScope;
	/** 授权由受信宿主签发，控制面不能通过 RPC 增加族或替换已撤销信号。 */
	readonly leases: ReadonlyMap<string, AbortSignal>;
	readonly model: Model<Api>;
	readonly resolveCredential: (signal: AbortSignal) => Promise<string | undefined>;
	/** 仅宿主可以预先绑定一个项目根文件；首次创建物理收据库必须显式声明。 */
	readonly projectRead?: { readonly file: string; readonly provision: boolean };
	/** 仅新建宿主预选的文本产物，不授予覆盖或选路权限。 */
	readonly projectCreate?:
		| { readonly file: string; readonly provision: boolean }
		| { readonly files: readonly string[]; readonly provision: boolean };
	readonly workerCount?: number;
	/** 仅按轮加载预选的文件工具；不从历史恢复披露或审批。 */
	readonly progressiveTools?: true;
	/** 限制整个 Host 代次至多接受一次模型调用，挂接新族不重置。 */
	readonly singleDispatch?: true;
	readonly verificationHeaders?: Readonly<Record<string, string>>;
	/** 受信 Desktop 为普通项目主服务授权的元数据，不能通过 CLI 或 Worker 提供。 */
	readonly projectHeaders?: Readonly<Record<string, string>>;
	readonly proxy?: ProxyConfig;
	readonly useProxy?: boolean;
}

function revisionFor(subject: string, revision: string, model: Model<Api>, extensions: readonly string[]) {
	const { api, provider, id, baseUrl, contextWindow, maxTokens } = model;
	return hash(["text-v1", subject, revision, api, provider, id, baseUrl, contextWindow, maxTokens, ...extensions]);
}

/** 仅重算离线读取所需的修订；不创建任何执行租约或凭据解析器。 */
export function knowledgeHistoryRevision(subject: string, roundId: string, model: Model<Api>, materials: string) {
	return revisionFor(subject, roundId, model, [materials]);
}

export function textBinding(
	options: CliTextOptions & {
		readonly cliText?: true;
		readonly toolHooks?: FileHookGrant;
		readonly desktopInstructions?: string;
		readonly codingInstructions?: string;
		readonly imageCacheRoot?: string;
		readonly productContext?: z.infer<typeof productContextSchema>;
		readonly additionalModels?: readonly Model<Api>[];
		readonly additionalService?: Pick<CliTextOptions, "model" | "resolveCredential">;
		readonly projectFamilies?: true;
		readonly autoCompaction?: true;
		readonly desktopMcp?: McpGrant;
		readonly desktopWorkspace?: {
			provision: boolean;
			edit?: true;
			command?: { windowsSandboxHostPath: string; shellPath: string; background?: true };
			commandTempRoot?: string;
		};
		readonly desktopDynamic?: { source: "plugin" | "mcp"; provision: boolean };
		readonly desktopContent?: { version: string; provision: boolean };
		readonly desktopRemote?: { provision: boolean };
		readonly imDelivery?: { target: string; provision: boolean };
	},
	batchInstructions?: string,
	skill?: Readonly<z.infer<typeof skillPrompt>>,
	source?: BatchSource & { readonly root: string },
	submit?: z.infer<typeof submitGrant>,
	knowledge?: { plan: KnowledgePlan; guide: string },
) {
	assertCliStorageRoot(options.directory);
	const { scope, model, resolveCredential, useProxy, desktopInstructions } = options;
	if (
		desktopInstructions !== undefined &&
		(!desktopInstructions.trim() ||
			options.projectRead ||
			options.projectCreate ||
			options.singleDispatch ||
			options.progressiveTools ||
			options.toolHooks ||
			batchInstructions !== undefined ||
			skill ||
			source ||
			submit ||
			knowledge)
	)
		throw new Error("Invalid desktop text binding");
	const content =
		options.desktopContent &&
		z.strictObject({ version: z.string().min(1).max(128), provision: z.boolean() }).parse(options.desktopContent);
	const target = content && contentTarget(content.version);
	const remote = options.desktopRemote;
	if (remote && (!desktopInstructions || content || options.desktopMcp || options.imDelivery))
		throw new Error("Invalid remote capabilities");
	if (!remote && scope.cwd.startsWith("ssh://")) throw new Error("Missing managed remote binding");
	if (!remote) assertCliStorageRoot(scope.cwd);
	const listing = remote && remoteTarget(scope.cwd);
	const im = options.imDelivery;
	if (
		im &&
		(options.singleDispatch ||
			submit ||
			options.leases.size !== 1 ||
			(options.workerCount !== undefined && options.workerCount !== 1))
	)
		throw new Error("Invalid IM attachment binding");
	const mcp = options.desktopMcp && mcpGrant.parse(options.desktopMcp);
	if (mcp && !desktopInstructions) throw new Error("Expected a desktop MCP binding");
	const declaration = mcp && declareMcp(mcp);
	const workspace =
		options.desktopWorkspace === undefined
			? undefined
			: z
					.strictObject({
						provision: z.boolean(),
						edit: z.literal(true).optional(),
						command: z
							.strictObject({
								windowsSandboxHostPath: path,
								shellPath: path,
								background: z.literal(true).optional(),
							})
							.optional(),
						commandTempRoot: path.optional(),
					})
					.parse(options.desktopWorkspace);
	if (!!workspace?.command !== !!workspace?.commandTempRoot) throw new Error("Missing command isolation");
	const dynamic =
		options.desktopDynamic &&
		z.strictObject({ source: z.enum(["plugin", "mcp"]), provision: z.boolean() }).parse(options.desktopDynamic);
	if (dynamic && (options.executionMode !== "sandbox" || options.verificationHeaders || im))
		throw new Error("Invalid desktop tools");
	if (workspace && (!desktopInstructions || mcp || remote || content || im || options.executionMode !== "sandbox"))
		throw new Error("Invalid workspace capabilities");
	const workspaceDigest = workspace && workspaceIdentity(scope.cwd);
	const additionalModels = options.additionalModels?.map((candidate) => {
		const entry = projectModelOption(model, candidate);
		if (!entry) throw new Error("Invalid project model");
		return entry;
	});
	const extra = options.additionalService;
	const service = extra && projectServiceOption(model, extra.model);
	if (
		extra &&
		(!service ||
			!options.projectFamilies ||
			options.verificationHeaders ||
			options.productContext?.manualChildren ||
			additionalModels?.some((m) => m.reasoning) ||
			typeof extra.resolveCredential !== "function")
	)
		throw new Error("Invalid additional project service");
	const serviceUrl = extra?.model.baseUrl;
	const leases = new Map(options.leases);
	// 按需分配只适用于共用同一项目撤权信号的窗口；逐族租约绝不扩为项目许可。
	const projectLease = options.projectFamilies ? leases.get(scope.family) : undefined;
	if (options.projectFamilies && (!projectLease || [...leases.values()].some((signal) => signal !== projectLease)))
		throw new Error("Expected one desktop project lease");
	const { provider, id: modelId, baseUrl, contextWindow, maxTokens } = model;
	const reasoning = reasoningPolicy(model);
	if (
		!leases.has(scope.family) ||
		![...leases.values()].some((signal) => !signal.aborted) ||
		!scope.subject.trim() ||
		!scope.revision.trim() ||
		!isAbsolute(options.entries) ||
		!isTextModel(model, !!options.projectFamilies || !!options.cliText) ||
		((reasoning || additionalModels?.some((m) => m.reasoning)) &&
			(options.verificationHeaders || options.productContext?.manualChildren)) ||
		(model.api !== "openai-responses" &&
			((!options.projectFamilies && !options.cliText) || options.verificationHeaders))
	)
		throw new Error("Invalid text session binding");
	const parsed = knowledge && knowledgePlan.safeParse(knowledge.plan);
	if (parsed && !parsed.success) throw new Error("Invalid knowledge plan");
	const plan = parsed?.data;
	if (
		plan &&
		(options.projectRead ||
			options.projectCreate ||
			options.singleDispatch ||
			options.progressiveTools ||
			options.toolHooks ||
			batchInstructions !== undefined ||
			skill ||
			source ||
			submit ||
			options.verificationHeaders ||
			plan.batches.length !== leases.size ||
			plan.batches.some((b) => !leases.has(b.family)) ||
			plan.batches[0].family !== scope.family ||
			resolve(plan.root, "processing_records") !== scope.cwd)
	)
		throw new Error("Invalid knowledge scope");
	const knowledgeDigest = plan && knowledge && knowledgeVersion(plan, knowledge.guide);
	const singleDispatch = options.singleDispatch;
	const progressiveTools = options.progressiveTools;
	const toolHooks = options.toolHooks === undefined ? undefined : fileHookGrant.parse(options.toolHooks);
	if (
		toolHooks &&
		(leases.size !== 1 ||
			singleDispatch ||
			batchInstructions ||
			!(toolHooks.tool === inputTool(0) ? options.projectRead : options.projectCreate))
	)
		throw new Error("Invalid file Hook scope");
	const fileHookDigest = toolHooks && fileHookVersion(scope.cwd, toolHooks);
	if (progressiveTools && (batchInstructions || singleDispatch || (!options.projectRead && !options.projectCreate)))
		throw new Error("Expected an interactive project tool catalog");
	if (source && (!batchInstructions || options.projectRead || singleDispatch))
		throw new Error("Invalid batch source binding");
	const read = source ? batchReading.parse(source) : options.projectRead && projectReading.parse(options.projectRead);
	const projectHeaders = projectRequestHeaders(options.projectHeaders);
	if (
		projectHeaders &&
		(!options.projectFamilies ||
			!desktopInstructions ||
			options.executionMode !== "sandbox" ||
			options.cliText ||
			options.verificationHeaders ||
			im ||
			mcp ||
			content ||
			remote)
	)
		throw new Error("Unexpected project headers");
	const headers = options.verificationHeaders && { ...options.verificationHeaders };
	if (
		headers &&
		(!singleDispatch ||
			batchInstructions ||
			options.projectRead ||
			Object.keys(headers).some((k) => /^(authorization|host|cookie|proxy-authorization)$/i.test(k)))
	)
		throw new Error("Unsupported verification headers");
	const proxy = options.proxy?.enabled ? structuredClone(options.proxy) : undefined;
	if (options.projectCreate && (singleDispatch || (read && read.provision !== options.projectCreate.provision)))
		throw new Error("Invalid project output binding");
	if (
		batchInstructions !== undefined &&
		(!batchInstructions.trim() ||
			Buffer.byteLength(batchInstructions) > 65536 ||
			leases.size !== 1 ||
			options.projectRead)
	)
		throw new Error("Invalid batch text binding");
	// 保持旧纯指令的字节格式与持久修订。带 Skill 时额外绑定完整私有信封，不在 argv 暴露正文。
	const { codingInstructions, productContext } = options;
	if (productContext?.pluginEffects && dynamic?.source !== "plugin") throw new Error("Missing project plugin binding");
	if (productContext !== undefined && !codingInstructions) throw new Error("Missing project mode binding");
	if (
		codingInstructions !== undefined &&
		(!codingInstructions.trim() || !desktopInstructions || !options.projectFamilies)
	)
		throw new Error("Invalid project modes");
	const workerPayload = codingInstructions
		? JSON.stringify(
				modeMaterials.parse({
					instructions: desktopInstructions,
					codingInstructions,
					productContext,
					imageCacheRoot: options.imageCacheRoot,
				}),
			)
		: declaration
			? JSON.stringify({ instructions: desktopInstructions, mcp: declaration })
			: skill === undefined
				? (desktopInstructions ?? batchInstructions)
				: JSON.stringify(batchEnvelope.parse({ instructions: batchInstructions, skill }));
	if (workerPayload && Buffer.byteLength(workerPayload) > 65536) throw new Error("Batch materials too large");
	const batchDigest = skill && workerPayload ? digest(workerPayload) : undefined;
	const instructions = desktopInstructions ?? batchInstructions;
	const instructionDigest = instructions ? digest(instructions) : undefined;
	const mcpDigest = declaration && workerPayload ? digest(workerPayload) : undefined;
	const readFiles = read ? ("files" in read ? read.files : [read.file]) : [];
	const sourceRoot = read && "root" in read ? read.root : undefined;
	const inputs = readFiles.map((file, index) => ({
		file,
		target: projectReadTarget(scope.cwd, options.directory, file, sourceRoot),
		tool: inputTool(index),
	}));
	const readTargets = inputs.map(({ target }) => target);
	const creation = options.projectCreate && projectCreation.parse(options.projectCreate);
	if (creation && "files" in creation && !batchInstructions) throw new Error("Expected dedicated batch outputs");
	const files = creation ? ("files" in creation ? creation.files : [creation.file]) : [];
	if (!source && readFiles.length && files.some((file) => canonicalFile(file) === canonicalFile(readFiles[0])))
		throw new Error("Project input and output must differ");
	const outputs = files.map((file, index) => ({
		file,
		target: projectCreateTarget(scope.cwd, file),
		tool: outputTool(index),
	}));
	const createTargets = outputs.map(({ target }) => target);
	const grant = submit && submitGrant.parse(submit);
	const provision = (read ?? creation ?? grant)?.provision === true;
	if (grant && (grant.provision !== provision || batchInstructions || singleDispatch || !leases.has(grant.family)))
		throw new Error("Invalid submit Hook policy");
	const rootIdentity = grant && boundFileDigest(scope.cwd, "submit");
	// 持久化版本绑定主体和目标，重开不能把旧上下文发给同名的另一个服务。
	const protocol = model.api === "openai-responses" ? undefined : completionApi.parse(model.api);
	const compatibility = protocol ? compat.parse(model.compat ?? {}) : undefined;
	const revision = revisionFor(scope.subject, scope.revision, model, [
		...(protocol ? ["completions-v1", hash(compatibility)] : []),
		...(reasoning ? ["project-reasoning-v1", hash(reasoning)] : []),
		...readTargets,
		...createTargets,
		...(instructionDigest ? [desktopInstructions ? "desktop-work-v1" : "batch-work-v1", instructionDigest] : []),
		...(productContext ? ["project-context-v1"] : []),
		...(productContext?.manualChildren ? ["manual-review-v1"] : []),
		...(productContext?.pluginEffects ? ["plugin-effects-v1"] : []),
		...(batchDigest ? ["batch-skill-v1", batchDigest] : []),
		...(mcpDigest ? ["desktop-mcp-v1", mcpDigest] : []),
		...(workspaceDigest ? ["desktop-workspace-v1", workspaceDigest] : []),
		...(workspace?.edit ? ["desktop-workspace-edit-v1"] : []),
		...(workspace?.command ? ["desktop-workspace-command-v1", hash(workspace.command)] : []),
		...(dynamic ? ["desktop-tools-v1", dynamic.source] : []),
		...(additionalModels ? ["desktop-models-v1", hash(additionalModels)] : []),
		...(service ? ["desktop-service-v1", hash(service)] : []),
		...(im ? [im.target] : []),
		...(target ? [target] : []),
		...(listing ? [listing] : []),
		...(progressiveTools ? ["turn-disclosure-v1"] : []),
		...(fileHookDigest ? ["file-hooks-v1", fileHookDigest] : []),
		...(knowledgeDigest ? [knowledgeDigest] : []),
	]);
	const binding = descriptor.parse({
		cwd: scope.cwd,
		directory: options.directory,
		subject: hash(scope.subject),
		agentId: scope.agentId,
		revision,
		families: [scope.family, ...[...leases.keys()].filter((id) => id !== scope.family)],
		cliText: options.cliText,
		desktopText: desktopInstructions ? true : undefined,
		projectFamilies: options.projectFamilies,
		autoCompaction: options.autoCompaction,
		codingDigest: codingInstructions && digest(codingInstructions),
		productDigest: productContext && workerPayload ? digest(workerPayload) : undefined,
		productForks: productContext ? true : undefined,
		additionalModels,
		service,
		workspaceDigest,
		workspaceEdit: workspace?.edit,
		workspaceCommand: workspace?.command ? true : undefined,
		workspaceBackground: workspace?.command?.background,
		dynamic: dynamic?.source,
		imTarget: im?.target,
		contentTarget: target,
		remoteTarget: listing,
		mcpTarget: declaration?.target,
		mcpName: declaration && mcpName(declaration),
		mcpDigest,
		knowledgeDigest,
		progressiveTools,
		fileHookDigest,
		fileHookTool: toolHooks?.tool,
		cost: model.cost,
		completionApi: protocol,
		reasoning,
		compat: compatibility,
		batchDigest,
		instructionDigest,
		createTargets,
		readTargets,
		provider,
		modelId,
		contextWindow,
		maxTokens,
	});
	// 工作区必须已存在。仅会话目录允许首次创建；其最近已存在的祖先不能是别名。
	if (!binding.remoteTarget) assertDirectory(binding.cwd);
	let parent = binding.directory;
	while (!lstatSync(parent, { throwIfNoEntry: false })) {
		const next = dirname(parent);
		if (next === parent) throw new Error("Invalid text storage root");
		parent = next;
	}
	assertDirectory(parent);
	const args = [JSON.stringify(binding)];
	const { scope: root, resolveScope, storageFamily } = project(binding);
	const identity = (id: string) => projectFamily(root, storageFamily?.(id) ?? id, binding.codingDigest);
	const signalFor = (family: string) =>
		leases.get(family) ?? (projectLease && resolveScope(family) ? projectLease : undefined);
	const canAccessDurable = (family: string) => signalFor(family)?.aborted === false;
	function requireLease(family: string) {
		const signal = signalFor(family);
		if (!signal || signal.aborted) throw new Error("CLI session authorization unavailable");
		return signal;
	}
	return {
		scope: root,
		storageFamily,
		reasoning: binding.reasoning,
		reasoningFor: (key: string) =>
			key === `${provider}/${modelId}`
				? binding.reasoning
				: binding.additionalModels?.find((m) => `${provider}/${m.id}` === key)?.reasoning,
		modelKeys: (binding.additionalModels || service) && [
			`${provider}/${modelId}`,
			...(binding.additionalModels ?? []).map((m) => `${provider}/${m.id}`),
			...(service ? [`${service.provider}/${service.model.id}`] : []),
		],
		codingDigest: binding.codingDigest,
		hasHistoryTree: (family: string) => !!identity(family)?.historyTree,
		hasProductContext: (family: string) => !!binding.productDigest && !!identity(family)?.historyTree,
		hasPlanMode: (family: string) => !!binding.productDigest && !!identity(family)?.planMode,
		canFork: (id: string) => storageFamily?.(id) === id && !!identity(id)?.historyTree,
		modeFor: (id: string) => identity(id)?.mode ?? ("work" as const),
		issueFamily: projectLease
			? (mode: "work" | "coding" = "work") => {
					projectLease.throwIfAborted();
					if (mode === "coding" && !binding.codingDigest) throw new Error("Missing coding authorization");
					return issueProjectFamily(
						root,
						mode === "coding" ? binding.codingDigest : undefined,
						!!binding.productDigest,
					);
				}
			: undefined,
		outputs,
		inputs,
		// 旧单文件调用方仍可取原目标；多项不能被静默折成首项。
		readTarget: inputs.length === 1 ? inputs[0].target : undefined,
		readFile: inputs.length === 1 ? inputs[0].file : undefined,
		resolveScope,
		args: () => args,
		workerInput: workerPayload
			? async (_epoch: number, signal: AbortSignal) => {
					signal.throwIfAborted();
					requireLease(root.family);
					return Buffer.from(workerPayload);
				}
			: undefined,
		canAccessDurable,
		leaseSignal: ({ family }: Readonly<DurableProcessScope>) => requireLease(family),
		matches: (actual: Model<Api>) =>
			isTextModel(actual, !!reasoning) &&
			isDeepStrictEqual(
				actual.reasoning ? projectReasoning.safeParse(getModelReasoningPreset(actual)).data : undefined,
				reasoning,
			) &&
			actual.reasoning === model.reasoning &&
			actual.api === model.api &&
			(!protocol || isDeepStrictEqual(actual.compat ?? {}, compatibility)) &&
			actual.provider === provider &&
			actual.id === modelId &&
			actual.baseUrl === baseUrl &&
			actual.maxTokens === maxTokens &&
			actual.contextWindow === contextWindow &&
			Object.entries(binding.cost).every(([key, price]) => actual.cost[key as keyof typeof actual.cost] === price),
		async hostInput(epoch: number, signal: AbortSignal) {
			signal.throwIfAborted();
			if (plan && epoch !== 1) throw new Error("Knowledge round cannot be reissued");
			const apiKey = await resolveCredential(signal);
			signal.throwIfAborted();
			const serviceKey = await extra?.resolveCredential(signal);
			if (extra && !serviceKey?.trim()) throw new Error("Additional model authorization unavailable");
			signal.throwIfAborted();
			if (!apiKey?.trim() || ![...leases.keys()].some(canAccessDurable))
				throw new Error("Model authorization unavailable");
			return Buffer.from(
				JSON.stringify({
					provider,
					modelId,
					baseUrl,
					apiKey,
					service: service && { baseUrl: serviceUrl, apiKey: serviceKey },
					productMaterials: binding.productDigest ? workerPayload : undefined,
					knowledge: plan,
					imProvision: im?.provision && epoch === 1,
					pageProvision: (content ?? remote)?.provision && epoch === 1,
					workspaceProvision: workspace?.provision && epoch === 1,
					command: workspace?.command,
					commandTempRoot: workspace?.commandTempRoot,
					dynamicProvision: dynamic?.provision && epoch === 1,
					mcp: mcp && { ...mcp, provision: mcp.provision && epoch === 1 },
					headers,
					projectHeaders,
					singleDispatch,
					submit: grant && { ...grant, rootIdentity, provision: provision && epoch === 1 },
					toolHooks,
					projectRead: read ? { files: readFiles, sourceRoot, provision: provision && epoch === 1 } : undefined,
					projectCreate: files.length ? { files, provision: provision && epoch === 1 } : undefined,
					useProxy,
					proxy: useProxy === false ? undefined : proxy,
					env: proxy
						? {}
						: {
								http_proxy: process.env.http_proxy ?? process.env.HTTP_PROXY,
								https_proxy: process.env.https_proxy ?? process.env.HTTPS_PROXY,
								no_proxy: process.env.no_proxy ?? process.env.NO_PROXY,
							},
				}),
			);
		},
	};
}

function assertDirectory(directory: string) {
	if (!lstatSync(directory).isDirectory() || realpathSync.native(directory) !== directory)
		throw new Error("Invalid text root");
}

function isTextModel(model: Model<Api>, allowReasoning = false) {
	const url = URL.parse(model.baseUrl);
	return (
		isProjectTextApi(model.api) &&
		model.input.includes("text") &&
		!model.gatewayUrl &&
		(allowReasoning || !model.reasoning) &&
		model.transportPreference !== "prefer-websocket" &&
		!Object.keys(model.headers ?? {}).length &&
		!!url &&
		!url.username &&
		!url.password &&
		!url.hash &&
		!url.search &&
		(url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "127.0.0.1"))
	);
}

export function textModel(
	provider: string,
	modelId: string,
	contextWindow: number,
	maxTokens: number,
	api: TextApi = "openai-responses",
	reasoning?: z.infer<typeof projectReasoning>,
) {
	return {
		provider,
		id: modelId,
		name: modelId,
		api,
		input: ["text"],
		baseUrl: "",
		reasoning: !!reasoning,
		...(reasoning && { reasoningLevels: reasoning.levels, defaultReasoningLevel: reasoning.default }),
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow,
		maxTokens,
	} satisfies Model<TextApi>;
}

function project(d: z.infer<typeof descriptor>) {
	const { cwd, subject, revision, agentId, families, directory } = d;
	const scope = { cwd, subject, revision, agentId, family: families[0] };
	const projectForks = !!d.projectFamilies && (!d.productDigest || !!d.productForks);
	const storageFamily = (id: string) => projectBranch(scope, id, d.codingDigest)?.familyId ?? id;
	const model = {
		...textModel(d.provider, d.modelId, d.contextWindow, d.maxTokens, d.completionApi, d.reasoning),
		cost: d.cost,
		...(d.compat && { compat: d.compat }),
	};
	return {
		scope,
		...(projectForks && { storageFamily }),
		directory,
		model,
		...(d.service && { service: d.service }),
		...((d.additionalModels || d.service) && {
			additionalModels: [
				...(d.additionalModels ?? []).map((m) => ({ ...m, provider: d.provider })),
				...(d.service ? [{ ...d.service.model, provider: d.service.provider }] : []),
			].map((m) => ({
				...textModel(m.provider, m.id, m.contextWindow, m.maxTokens, d.completionApi, m.reasoning),
				...(m.compat && { compat: m.compat }),
				cost: m.cost,
			})),
		}),
		readTargets: d.readTargets,
		...(d.imTarget && { imTarget: d.imTarget }),
		...(d.contentTarget && { contentTarget: d.contentTarget, families: d.families }),
		...(d.remoteTarget && { remoteTarget: d.remoteTarget, families: d.families }),
		...(d.knowledgeDigest && { knowledgeDigest: d.knowledgeDigest }),
		...(d.desktopText && { desktopText: true as const }),
		...(d.autoCompaction && { autoCompaction: true as const }),
		...(d.projectFamilies && {
			projectFamilies: true as const,
			codingDigest: d.codingDigest,
			productDigest: d.productDigest,
		}),
		...(d.workspaceDigest && { workspaceDigest: d.workspaceDigest, families: d.families }),
		...(d.workspaceEdit && { workspaceEdit: true as const }),
		...(d.workspaceCommand && { workspaceCommand: true as const }),
		...(d.workspaceBackground && { workspaceBackground: true as const }),
		...(d.dynamic && { dynamic: d.dynamic, families: d.families }),
		...(d.mcpTarget && { mcpTarget: d.mcpTarget, mcpDigest: d.mcpDigest, mcpName: d.mcpName, families: d.families }),
		...(d.progressiveTools && { progressiveTools: true as const }),
		...(d.fileHookDigest && { fileHookDigest: d.fileHookDigest, fileHookTool: d.fileHookTool }),
		createTargets: d.createTargets,
		batchDigest: d.batchDigest,
		instructionDigest: d.instructionDigest,
		resolveScope: (family: string) =>
			families.includes(family) ||
			(d.projectFamilies && projectFamily(scope, projectForks ? storageFamily(family) : family, d.codingDigest))
				? { ...scope, family }
				: undefined,
	};
}

export function textScope(role: "host" | "worker") {
	if (!process.send || !process.connected || process.env.PI_SQUARE_DURABLE_ROLE !== role || process.argv.length !== 3)
		throw new Error("Expected private text IPC");
	try {
		const d = descriptor.parse(JSON.parse(process.argv[2]));
		assertCliStorageRoot(d.directory);
		if (!d.remoteTarget) {
			assertCliStorageRoot(d.cwd);
			assertDirectory(d.cwd);
		}
		assertDirectory(d.directory);
		if (d.batchDigest && !d.instructionDigest) throw new Error("Missing batch instructions");
		if (d.instructionDigest && !d.desktopText) {
			if (d.families.length !== 1) throw new Error("Invalid dedicated batch process");
			const tmp = resolve(d.cwd, ".tmp");
			assertDirectory(tmp);
			// 只有独占此任务的子进程才可设置进程级临时目录；不接收任意环境键值。
			process.env.TMPDIR = process.env.TEMP = process.env.TMP = tmp;
		}
		const binding = project(d);
		if (!d.progressiveTools) return binding;
		const tools = projectTools(binding);
		const disclosure = createTurnToolDisclosure(new Map([...tools].map(([name, entry]) => [name, entry.definition])));
		return { ...binding, deferred: { instructions: disclosure.instructions, search: disclosure.search.name } };
	} catch {
		throw new Error("Invalid text process descriptor");
	}
}

export function readBatchMaterials(binding: ReturnType<typeof textScope>, bytes: Uint8Array) {
	try {
		const value = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
		if (binding.codingDigest) {
			const modes = modeMaterials.parse(JSON.parse(value));
			if (
				(modes.productContext ? digest(value) : undefined) !== binding.productDigest ||
				(modes.productContext?.manualChildren &&
					(binding.service || binding.model.reasoning || binding.additionalModels?.some((m) => m.reasoning)))
			)
				throw new Error("Project material mismatch");
			if (
				digest(modes.instructions) !== binding.instructionDigest ||
				digest(modes.codingInstructions) !== binding.codingDigest
			)
				throw new Error("Invalid project instructions");
			return { ...modes, skill: undefined, mcp: undefined };
		}
		if (binding.mcpDigest) {
			if (digest(value) !== binding.mcpDigest) throw new Error("Invalid MCP materials");
			const { instructions, mcp } = z
				.strictObject({ instructions: z.string(), mcp: mcpDeclaration })
				.parse(JSON.parse(value));
			if (
				digest(instructions) !== binding.instructionDigest ||
				mcp.target !== binding.mcpTarget ||
				mcpName(mcp) !== binding.mcpName
			)
				throw new Error("Invalid MCP tool");
			return { instructions, mcp, skill: undefined };
		}
		if (digest(value) !== (binding.batchDigest ?? binding.instructionDigest)) throw new Error("Invalid materials");
		const batch = binding.batchDigest
			? batchEnvelope.parse(JSON.parse(value))
			: { instructions: value, skill: undefined };
		if (digest(batch.instructions) !== binding.instructionDigest) throw new Error("Invalid instructions");
		return { ...batch, mcp: undefined };
	} catch {
		// 解析错误可能包含私有指令，不能随握手失败向外传播。
		throw new Error("Batch material mismatch");
	}
}
export function permitsPluginEffects(materials?: ReturnType<typeof readBatchMaterials>) {
	return !!materials && "productContext" in materials && materials.productContext?.pluginEffects === true;
}
export function permitsManualChildren(materials?: ReturnType<typeof readBatchMaterials>) {
	return !!materials && "productContext" in materials && materials.productContext?.manualChildren === true;
}
function digest(value: string) {
	return createHash("sha256").update(value).digest("hex");
}
export function projectTools(binding?: ReturnType<typeof project>) {
	if (binding?.workspaceDigest)
		return workspaceTools(
			binding.workspaceDigest,
			binding.workspaceEdit,
			binding.workspaceCommand,
			binding.workspaceBackground,
		);
	const tools = new Map<
		string,
		{ target: string; definition: RuntimeToolDefinition; accepts(input: unknown): boolean }
	>();
	async function unavailable(): Promise<never> {
		throw new Error("Direct file access unavailable");
	}
	if (binding?.remoteTarget) {
		tools.set(remoteTool, {
			target: binding.remoteTarget,
			definition: {
				name: remoteTool,
				label: "List remote project",
				description:
					"List up to 64 non-hidden top-level files and folders in the selected remote project after approval. No path arguments. If unavailable, do not retry without another user request.",
				inputSchema: Type.Object({}, { additionalProperties: false }),
				execute: unavailable,
			},
			accepts: (input) => isDeepStrictEqual(input, {}),
		});
	}
	if (binding?.contentTarget) {
		tools.set(contentTool, {
			target: binding.contentTarget,
			definition: {
				name: contentTool,
				label: "Inspect content project",
				description:
					"Inspect the current project's content workflow summary after approval. Returns revision, counts, readiness and diagnostic counts only. Cannot edit, run or switch projects.",
				inputSchema: Type.Object(
					{
						operation: Type.Literal("inspect"),
						input: Type.Object({ view: Type.Literal("summary") }, { additionalProperties: false }),
					},
					{ additionalProperties: false },
				),
				execute: unavailable,
			},
			accepts: (input) => isDeepStrictEqual(input, contentSummary),
		});
	}
	if (binding?.imTarget) {
		const name = "im_send_attachment";
		tools.set(name, {
			target: binding.imTarget,
			definition: {
				name,
				label: "Send IM attachment",
				description:
					"Send the single owner-selected attachment to this chat after approval. Do not supply a path or recipient.",
				inputSchema: Type.Object({}, { additionalProperties: false }),
				execute: unavailable,
			},
			accepts: (input) =>
				!!input && typeof input === "object" && !Array.isArray(input) && Object.keys(input).length === 0,
		});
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

// 只在已验证的会话范围内选择指令。共享子进程不随窗口当前偏好切换另一会话的模式。
export function projectMode(binding: ReturnType<typeof textScope> | undefined, family: string) {
	return binding?.projectFamilies
		? projectFamily(binding.scope, binding.storageFamily?.(family) ?? family, binding.codingDigest)
		: undefined;
}

export function projectContextFiles(cwd: string, context?: z.infer<typeof productContextSchema>) {
	return context?.instructions === undefined ? [] : [{ path: join(cwd, "AGENTS.md"), content: context.instructions }];
}

// 重新编译获批的静态部分，目标和计划块只接受对应的产品模板。
function productPrompt(
	context: Context,
	cwd: string,
	mode: "work" | "coding",
	planMode: boolean,
	materials?: ReturnType<typeof readBatchMaterials>,
	frame?: DurableReply<"tools.frame">,
) {
	if (!materials || !("productContext" in materials) || !materials.productContext || !context.systemPrompt)
		return false;
	if (frame && !materials.productContext.pluginEffects) return false;
	const selected = context.tools ?? [];
	const draft = buildSystemPromptDraft({
		scenario: "project",
		cwd,
		modePrompt: mode === "coding" ? materials.codingInstructions : materials.instructions,
		contextFiles: projectContextFiles(cwd, materials.productContext),
		agentPlugins: frame && {
			systemPromptContributions: frame.blocks.map(({ owner: pluginId, ...block }) => ({
				pluginId,
				operations: [
					{
						type: "addBlock",
						block: { ...block, type: "plugin", enabled: true, source: { kind: "plugin", pluginId } },
					},
				],
			})),
		},
		selectedTools: selected.map((t) => t.name),
		toolDescriptions: Object.fromEntries(selected.map((t) => [t.name, t.description])),
	});
	const { content, promptCacheBlocks } = compileSystemPromptDraft(draft);
	const actual = context.systemPrompt;
	const canSubmitPlan = selected.some((t) => t.name === "exit_plan_mode");
	if (actual === content) return !canSubmitPlan;
	const footer = promptCacheBlocks.find((b) => b.id === "core.footer");
	if (
		!footer ||
		actual.length <= content.length + 2 ||
		!actual.startsWith(content.slice(0, footer.start)) ||
		!actual.endsWith(content.slice(footer.start - 2))
	)
		return false;
	const feature = actual.slice(footer.start, actual.length - footer.length - 2);
	return (
		(planMode && canSubmitPlan && feature === renderPlanModeInstructions({ canSubmitPlan })) ||
		(!canSubmitPlan && isGoalInstruction(feature))
	);
}

export function assertTextContext(
	context: Context,
	binding?: ReturnType<typeof textScope>,
	knowledgeGuide?: string,
	surface?: ProjectToolSurface,
	family?: string,
	materials?: ReturnType<typeof readBatchMaterials>,
	selected?: Model<Api>,
	frame?: DurableReply<"tools.frame">,
) {
	const deferred = binding && "deferred" in binding ? binding.deferred : undefined;
	const project = family ? projectMode(binding, family) : undefined;
	const replay =
		binding &&
		selected &&
		selected.provider === binding.model.provider &&
		selected.api === binding.model.api &&
		(selected.id === binding.model.id ? binding.model : binding.additionalModels?.find((m) => m.id === selected.id))
			?.reasoning;
	const full = !!binding?.productDigest && !!project?.historyTree;
	const expected = project?.mode === "coding" ? binding?.codingDigest : binding?.instructionDigest;
	const projection = surface?.disclosure?.project(frame?.hidden);
	const search = projection?.search;
	const permitted = (name: string) =>
		(full &&
			(name === "get_goal" ||
				name === "update_goal" ||
				(project?.planMode && (name === "exit_plan_mode" || name === "ask_user_question")) ||
				name === "todo" ||
				(name === "subagent_master" && permitsManualChildren(materials)))) ||
		(!!binding?.dynamic &&
			(projection ? projection.listed.has(name) : surface?.definitions.has(name) === true) &&
			!frame?.hidden.includes(name)) ||
		(!!binding?.workspaceCommand && name === commandTool) ||
		(!!binding?.workspaceBackground && name === backgroundCommandTool) ||
		(!!binding?.imTarget && name === "im_send_attachment") ||
		(!!binding?.contentTarget && name === contentTool) ||
		(!!binding?.workspaceDigest &&
			(name === inputTool(0) || name === outputTool(0) || (binding.workspaceEdit === true && name === editTool))) ||
		(!!binding?.remoteTarget && name === remoteTool) ||
		(!!binding?.mcpName && name === binding.mcpName) ||
		(!!binding?.knowledgeDigest && knowledgeNames.some((tool) => tool === name)) ||
		(!!deferred && name === deferred.search) ||
		binding?.readTargets.some((_, index) => name === inputTool(index)) === true ||
		binding?.createTargets.some((_, index) => name === outputTool(index)) === true;
	const last = context.messages.at(-1)?.role;
	const names = context.tools?.map((tool) => tool.name) ?? [];
	function authorizedPrompt() {
		if (binding?.knowledgeDigest) return !!knowledgeGuide && context.systemPrompt === knowledgeGuide;
		if (deferred) return context.systemPrompt === deferred.instructions && names.includes(deferred.search);
		// 自动摘要可能在工具租约内发起，不携带任何工具和索引。
		if (!names.length && context.systemPrompt && digest(context.systemPrompt) === expected) return true;
		let prompt = context.systemPrompt;
		if (projection?.instructions) {
			const suffix = `\n\n${projection.instructions}`;
			if (!search || !names.includes(search.name) || !prompt?.endsWith(suffix)) return false;
			prompt = prompt.slice(0, -suffix.length);
		}
		for (const tool of context.tools ?? []) {
			const declared = tool.name === search?.name ? search : surface?.definitions.get(tool.name);
			if (
				declared &&
				(tool.description !== declared.description ||
					!isDeepStrictEqual(structuredClone(tool.parameters), structuredClone(declared.inputSchema)))
			)
				return false;
		}
		if (!full) return (prompt ? digest(prompt) : undefined) === expected;
		return productPrompt(
			{ ...context, systemPrompt: prompt },
			binding.scope.cwd,
			project.mode,
			project.planMode,
			materials,
			frame,
		);
	}
	if (
		!authorizedPrompt() ||
		(last !== "user" && last !== "toolResult") ||
		new Set(names).size !== names.length ||
		names.some((name) => !permitted(name)) ||
		context.messages.some((message) => {
			// 历史可能有早先一代工具；只有本轮目录允许生成新的物理调用。
			if (message.role === "toolResult" && !binding?.dynamic && !permitted(message.toolName)) return true;
			if (typeof message.content === "string") return message.role !== "user";
			return (
				!message.content.length ||
				message.content.some((part) => {
					if (part.type === "text") return typeof part.text !== "string";
					if (message.role !== "assistant") return true;
					if (part.type === "thinking") return !replay || !replayableThought(selected, message, part);
					if (part.type !== "toolCall" || (!binding?.dynamic && !permitted(part.name))) return true;
					return (
						part.thoughtSignature !== undefined &&
						(!replay || !replayableToolSignature(selected, message, part.id, part.thoughtSignature))
					);
				})
			);
		})
	)
		throw new Error("Unsupported text conversation");
	return search && names.includes(search.name) ? projection : undefined;
}
