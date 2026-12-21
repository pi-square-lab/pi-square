import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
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
const price = z.number().nonnegative();
const rates = z.strictObject({ input: price, output: price, cacheRead: price, cacheWrite: price });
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
		instructionDigest: z
			.string()
			.regex(/^[a-f0-9]{64}$/)
			.optional(),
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
			new Set(d.families).size === d.families.length,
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
	readonly workerCount?: number;
	/** 限制整个 Host 代次至多接受一次模型调用，挂接新族不重置。 */
	readonly singleDispatch?: true;
	readonly verificationHeaders?: Readonly<Record<string, string>>;
	readonly proxy?: ProxyConfig;
	readonly useProxy?: boolean;
}

export function textBinding(options: CliTextOptions, batchInstructions?: string) {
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
	const hash = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
	if (
		batchInstructions !== undefined &&
		(!batchInstructions.trim() ||
			Buffer.byteLength(batchInstructions) > 65536 ||
			leases.size !== 1 ||
			options.projectRead)
	)
		throw new Error("Invalid batch text binding");
	const instructionDigest = batchInstructions ? digest(batchInstructions) : undefined;
	const readFile = options.projectRead && projectFile.parse(options.projectRead.file);
	const provision = options.projectRead?.provision === true;
	const readTarget = readFile ? `file:read:${hash([scope.cwd, readFile])}` : undefined;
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
		...(instructionDigest ? ["batch-work-v1", instructionDigest] : []),
	]);
	const binding = descriptor.parse({
		cwd: scope.cwd,
		directory: options.directory,
		subject: hash(scope.subject),
		agentId: scope.agentId,
		revision,
		families: [scope.family, ...[...leases.keys()].filter((id) => id !== scope.family)],
		cost: model.cost,
		instructionDigest,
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
		readTarget,
		readFile,
		resolveScope,
		args: () => args,
		workerInput: batchInstructions
			? async (_epoch: number, signal: AbortSignal) => {
					signal.throwIfAborted();
					requireLease(root.family);
					return Buffer.from(batchInstructions);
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
					projectRead: readFile ? { file: readFile, provision: provision && epoch === 1 } : undefined,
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
		if (d.instructionDigest) {
			if (d.families.length !== 1 || d.readTarget) throw new Error("Invalid dedicated batch process");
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

function digest(value: string) {
	return createHash("sha256").update(value).digest("hex");
}
export function assertTextContext(context: Context, readTarget?: string, instructionDigest?: string) {
	const last = context.messages.at(-1)?.role;
	if (
		(context.systemPrompt ? digest(context.systemPrompt) : undefined) !== instructionDigest ||
		(last !== "user" && !(readTarget && last === "toolResult")) ||
		(context.tools?.length &&
			(!readTarget || context.tools.length !== 1 || context.tools[0].name !== "read_project_file")) ||
		context.messages.some((message) => {
			if (message.role === "toolResult" && (!readTarget || message.toolName !== "read_project_file")) return true;
			if (typeof message.content === "string") return message.role !== "user";
			return (
				!message.content.length ||
				message.content.some((part) =>
					part.type === "text"
						? typeof part.text !== "string"
						: !(
								readTarget &&
								message.role === "assistant" &&
								part.type === "toolCall" &&
								part.name === "read_project_file"
							),
				)
			);
		})
	)
		throw new Error("Unsupported text conversation");
}
