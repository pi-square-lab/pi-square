import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { Api, Context, Model, ProxyConfig } from "@tengen/ai";
import type { DurableProcessScope } from "@tengen/runtime-node/durable";
import { z } from "zod";

const id = z
	.string()
	.max(128)
	.regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/);
const path = z.string().refine((p) => isAbsolute(p) && resolve(p) === p);
export const projectFile = z
	.string()
	.max(128)
	.regex(/^[\p{L}\p{N}_-][\p{L}\p{N}_. -]*[\p{L}\p{N}_-]$/u)
	.refine((v) => !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(v));
export const projectOutput = projectFile.refine(
	(file) => /^[\p{L}\p{Nd}_-][\p{L}\p{Nd}_ -]*\.(?:txt|md)$/iu.test(file) && !file.includes(" ."),
);
const maxOutputs = 8;
const canonicalFile = (name: string) => name.normalize().toLowerCase();
export const projectOutputs = z
	.array(projectOutput)
	.min(1)
	.max(maxOutputs)
	.refine((files) => new Set(files.map(canonicalFile)).size === files.length);
const projectCreation = z.union([
	z.strictObject({ file: projectOutput, provision: z.boolean() }),
	z.strictObject({ files: projectOutputs, provision: z.boolean() }),
]);

// 序号绑定目标，不向模型暴露文件名；首个工具继续使用原单文件名称和合同。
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

// 审批和重开都要绑定到原目录对象，而不只校验同名路径。
function boundFileDigest(cwd: string, file: string) {
	const root = lstatSync(cwd, { bigint: true });
	if (!root.isDirectory() || !root.ino || realpathSync.native(cwd) !== cwd) throw new Error("Invalid project root");
	return hash([cwd, file, String(root.dev), String(root.ino), String(root.birthtimeNs)]);
}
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
const price = z.number().nonnegative();
const rates = z.strictObject({ input: price, output: price, cacheRead: price, cacheWrite: price });
const skillPrompt = z.strictObject({
	// 发现器对旧名称仅告警。这里验证可无损嵌入技能块的引用，大小由整个私有信封约束。
	name: z
		.string()
		.min(1)
		.refine((name) => name.trim() === name && !/["<>\r\n]/.test(name)),
	injection: z.string().min(1),
});
const batchEnvelope = z.strictObject({ instructions: z.string().min(1), skill: skillPrompt });
const descriptor = z
	.strictObject({
		cwd: path,
		directory: path,
		subject: id,
		agentId: id,
		revision: id,
		families: z.array(id).min(1).max(32),
		provider: id,
		modelId: id,
		cost: rates,
		batchDigest: z
			.string()
			.regex(/^[a-f0-9]{64}$/)
			.optional(),
		instructionDigest: z
			.string()
			.regex(/^[a-f0-9]{64}$/)
			.optional(),
		createTargets: z.array(z.string().regex(/^file:create:[a-f0-9]{64}$/)).max(maxOutputs),
		readTarget: z
			.string()
			.regex(/^file:read:[a-f0-9]{64}$/)
			.optional(),
		contextWindow: z.number().int().positive(),
		maxTokens: z.number().int().positive(),
	})
	.refine(
		(d) =>
			d.maxTokens < d.contextWindow &&
			d.provider.length + d.modelId.length < 256 &&
			new Set(d.families).size === d.families.length &&
			new Set(d.createTargets).size === d.createTargets.length &&
			(d.createTargets.length <= 1 || !!d.instructionDigest),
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
	/** 限制整个 Host 代次至多接受一次模型调用，挂接新族不重置。 */
	readonly singleDispatch?: true;
	readonly verificationHeaders?: Readonly<Record<string, string>>;
	readonly proxy?: ProxyConfig;
	readonly useProxy?: boolean;
}

export function textBinding(
	options: CliTextOptions,
	batchInstructions?: string,
	skill?: Readonly<z.infer<typeof skillPrompt>>,
	source?: { readonly root: string; readonly file: string; readonly provision: boolean },
) {
	const { scope, model, resolveCredential, useProxy } = options;
	const leases = new Map(options.leases);
	const canAccessDurable = (id: string) => leases.get(id)?.aborted === false;
	const { provider, id: modelId, baseUrl, api, contextWindow, maxTokens } = model;
	if (
		!leases.has(scope.family) ||
		![...leases.keys()].some(canAccessDurable) ||
		!scope.subject.trim() ||
		!scope.revision.trim() ||
		!isAbsolute(options.entries) ||
		!isTextModel(model)
	)
		throw new Error("Invalid text session binding");
	const singleDispatch = options.singleDispatch;
	if (
		source &&
		(!batchInstructions ||
			options.projectRead ||
			singleDispatch ||
			typeof source.provision !== "boolean" ||
			typeof source.root !== "string")
	)
		throw new Error("Invalid batch source binding");
	const read = source ?? options.projectRead;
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
	const workerPayload =
		skill === undefined
			? batchInstructions
			: JSON.stringify(batchEnvelope.parse({ instructions: batchInstructions, skill }));
	if (workerPayload && Buffer.byteLength(workerPayload) > 65536) throw new Error("Batch materials too large");
	const batchDigest = skill && workerPayload ? digest(workerPayload) : undefined;
	const instructionDigest = batchInstructions ? digest(batchInstructions) : undefined;
	const readFile = read && projectFile.parse(read.file);
	const sourceRoot = source?.root;
	const creation = options.projectCreate && projectCreation.parse(options.projectCreate);
	if (creation && "files" in creation && !batchInstructions) throw new Error("Expected dedicated batch outputs");
	const files = creation ? ("files" in creation ? creation.files : [creation.file]) : [];
	if (!source && readFile && files.some((file) => canonicalFile(file) === canonicalFile(readFile)))
		throw new Error("Project input and output must differ");
	const outputs = files.map((file, index) => ({
		file,
		target: projectCreateTarget(scope.cwd, file),
		tool: outputTool(index),
	}));
	const createTargets = outputs.map(({ target }) => target);
	const provision = (read ?? creation)?.provision === true;
	const readTarget = readFile ? projectReadTarget(scope.cwd, options.directory, readFile, sourceRoot) : undefined;
	// 持久化版本绑定主体和目标，重开不能把旧上下文发给同名的另一个服务。
	const revision = hash([
		"text-v1",
		scope.subject,
		scope.revision,
		api,
		provider,
		modelId,
		baseUrl,
		contextWindow,
		maxTokens,
		...(readTarget ? [readTarget] : []),
		...createTargets,
		...(instructionDigest ? ["batch-work-v1", instructionDigest] : []),
		...(batchDigest ? ["batch-skill-v1", batchDigest] : []),
	]);
	const binding = descriptor.parse({
		cwd: scope.cwd,
		directory: options.directory,
		subject: hash(scope.subject),
		agentId: scope.agentId,
		revision,
		families: [scope.family, ...[...leases.keys()].filter((id) => id !== scope.family)],
		cost: model.cost,
		batchDigest,
		instructionDigest,
		createTargets,
		readTarget,
		provider,
		modelId,
		contextWindow,
		maxTokens,
	});
	// 工作区必须已存在。仅会话目录允许首次创建；其最近已存在的祖先不能是别名。
	assertDirectory(binding.cwd);
	let parent = binding.directory;
	while (!lstatSync(parent, { throwIfNoEntry: false })) {
		const next = dirname(parent);
		if (next === parent) throw new Error("Invalid text storage root");
		parent = next;
	}
	assertDirectory(parent);
	const args = [JSON.stringify(binding)];
	const { scope: root, resolveScope } = project(binding);
	function requireLease(family: string) {
		const signal = leases.get(family);
		if (!signal || signal.aborted) throw new Error("CLI session authorization unavailable");
		return signal;
	}
	return {
		scope: root,
		outputs,
		readTarget,
		readFile,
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
			isTextModel(actual) &&
			actual.provider === provider &&
			actual.id === modelId &&
			actual.baseUrl === baseUrl &&
			actual.maxTokens === maxTokens &&
			actual.contextWindow === contextWindow &&
			Object.entries(binding.cost).every(([key, price]) => actual.cost[key as keyof typeof actual.cost] === price),
		async hostInput(epoch: number, signal: AbortSignal) {
			signal.throwIfAborted();
			const apiKey = await resolveCredential(signal);
			signal.throwIfAborted();
			if (!apiKey?.trim() || ![...leases.keys()].some(canAccessDurable))
				throw new Error("Model authorization unavailable");
			return Buffer.from(
				JSON.stringify({
					provider,
					modelId,
					baseUrl,
					apiKey,
					headers,
					singleDispatch,
					projectRead: readFile ? { file: readFile, sourceRoot, provision: provision && epoch === 1 } : undefined,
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

function isTextModel(model: Model<Api>) {
	const url = URL.parse(model.baseUrl);
	return (
		model.api === "openai-responses" &&
		model.input.includes("text") &&
		!model.gatewayUrl &&
		!model.reasoning &&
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

export function textModel(provider: string, modelId: string, contextWindow: number, maxTokens: number) {
	return {
		provider,
		id: modelId,
		name: modelId,
		api: "openai-responses",
		input: ["text"],
		baseUrl: "",
		reasoning: false,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow,
		maxTokens,
	} satisfies Model<"openai-responses">;
}

function project(d: z.infer<typeof descriptor>) {
	const { cwd, subject, revision, agentId, families, directory } = d;
	const scope = { cwd, subject, revision, agentId, family: families[0] };
	const model = { ...textModel(d.provider, d.modelId, d.contextWindow, d.maxTokens), cost: d.cost };
	return {
		scope,
		directory,
		model,
		readTarget: d.readTarget,
		createTargets: d.createTargets,
		batchDigest: d.batchDigest,
		instructionDigest: d.instructionDigest,
		resolveScope: (family: string) => (families.includes(family) ? { ...scope, family } : undefined),
	};
}

export function textScope(role: "host" | "worker") {
	if (!process.send || !process.connected || process.env.TENGEN_DURABLE_ROLE !== role || process.argv.length !== 3)
		throw new Error("Expected private text IPC");
	try {
		const d = descriptor.parse(JSON.parse(process.argv[2]));
		assertDirectory(d.cwd);
		assertDirectory(d.directory);
		if (d.batchDigest && !d.instructionDigest) throw new Error("Missing batch instructions");
		if (d.instructionDigest) {
			if (d.families.length !== 1) throw new Error("Invalid dedicated batch process");
			const tmp = resolve(d.cwd, ".tmp");
			assertDirectory(tmp);
			// 只有独占此任务的子进程才可设置进程级临时目录；不接收任意环境键值。
			process.env.TMPDIR = process.env.TEMP = process.env.TMP = tmp;
		}
		return project(d);
	} catch {
		throw new Error("Invalid text process descriptor");
	}
}

export function readBatchMaterials(binding: ReturnType<typeof textScope>, bytes: Uint8Array) {
	try {
		const value = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
		if (digest(value) !== (binding.batchDigest ?? binding.instructionDigest)) throw new Error("Invalid materials");
		const batch = binding.batchDigest
			? batchEnvelope.parse(JSON.parse(value))
			: { instructions: value, skill: undefined };
		if (digest(batch.instructions) !== binding.instructionDigest) throw new Error("Invalid instructions");
		return batch;
	} catch {
		// 解析错误可能包含私有指令，不能随握手失败向外传播。
		throw new Error("Batch material mismatch");
	}
}
function digest(value: string) {
	return createHash("sha256").update(value).digest("hex");
}
export function assertTextContext(context: Context, binding?: ReturnType<typeof textScope>) {
	const permitted = (name: string) =>
		(name === "read_project_file" && !!binding?.readTarget) ||
		binding?.createTargets.some((_, index) => name === outputTool(index)) === true;
	const last = context.messages.at(-1)?.role;
	const names = context.tools?.map((tool) => tool.name) ?? [];
	if (
		(context.systemPrompt ? digest(context.systemPrompt) : undefined) !== binding?.instructionDigest ||
		(last !== "user" && last !== "toolResult") ||
		new Set(names).size !== names.length ||
		names.some((name) => !permitted(name)) ||
		context.messages.some((message) => {
			if (message.role === "toolResult" && !permitted(message.toolName)) return true;
			if (typeof message.content === "string") return message.role !== "user";
			return (
				!message.content.length ||
				message.content.some((part) =>
					part.type === "text"
						? typeof part.text !== "string"
						: !(message.role === "assistant" && part.type === "toolCall" && permitted(part.name)),
				)
			);
		})
	)
		throw new Error("Unsupported text conversation");
}
