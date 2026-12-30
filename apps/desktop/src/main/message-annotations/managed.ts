import { dirname, join } from "node:path";
import { type CliTextOptions, textBinding } from "@pi-square/cli-host/durable/text-binding";
import { RuntimeHost, type RuntimeHostSessionAssembly } from "@pi-square/runtime-core";
import { createDurableProcesses, type DurableProcessScope, operationDigest } from "@pi-square/runtime-node/durable";
import { managedDirectoryReader } from "../agent-runtime/managed-directory-reader.js";
import type { ConfirmOperation } from "../agent-runtime/managed-tool-bridge.js";
import { mainT } from "../i18n/index.js";
import { ANNOTATION_SYSTEM_PROMPT } from "./context.js";
import { type AnnotationCompletion, AnnotationTerminalFailure, UnconfirmedAnnotation } from "./service.js";
import type { StoredAnnotation } from "./store.js";

export interface AnnotationSourceLease {
	path: string;
	familyPath: string;
	modelKey: string;
	scope: DurableProcessScope;
	connection: AbortSignal;
	check(): void;
	requireCreation(): void;
}

export interface AnnotationGrant
	extends Pick<AnnotationSourceLease, "path" | "familyPath" | "modelKey" | "check" | "requireCreation"> {
	signal: AbortSignal;
	run(
		note: StoredAnnotation,
		signal: AbortSignal,
		onText: (text: string) => void,
		replay: boolean,
	): Promise<AnnotationCompletion>;
}

type Authority = Pick<CliTextOptions, "entries" | "resolveCredential" | "proxy" | "useProxy"> & {
	models: readonly CliTextOptions["model"][];
	additionalService?: Pick<CliTextOptions, "model" | "resolveCredential">;
	lease(scope: DurableProcessScope): AbortSignal;
	confirm: ConfirmOperation;
	signal: AbortSignal;
};

/** 批注只有当前模型的文本能力。原项目授权不向这对进程传递文件、插件或工具。 */
export function managedAnnotations(authority: Authority) {
	const models = structuredClone(authority.models).map((model) => ({
		model,
		resolveCredential:
			model.provider === authority.additionalService?.model.provider
				? authority.additionalService.resolveCredential
				: authority.resolveCredential,
	}));
	const active = new Set<Promise<AnnotationCompletion>>();
	function capture(source: AnnotationSourceLease): AnnotationGrant {
		const { path, familyPath, modelKey, scope, connection, check, requireCreation } = source;
		const selected = models.find(({ model }) => `${model.provider}/${model.id}` === modelKey);
		if (!selected) throw new Error("Unbound annotation model");
		const signal = AbortSignal.any([connection, authority.signal, authority.lease(scope)]);
		return {
			path,
			familyPath,
			modelKey,
			check,
			requireCreation,
			signal,
			async run(note, cancellation, onText, replay) {
				check();
				if (active.size >= 4) throw new Error("Annotation capacity exceeded");
				const operation = execute(
					source,
					note,
					onText,
					replay,
					{
						...authority,
						...selected,
						signal,
					},
					cancellation,
				);
				active.add(operation);
				try {
					return await operation;
				} finally {
					active.delete(operation);
				}
			},
		};
	}
	return {
		capture,
		drain: async () => {
			await Promise.allSettled(active);
		},
	};
}

async function execute(
	source: AnnotationSourceLease,
	note: StoredAnnotation,
	onText: (text: string) => void,
	replay: boolean,
	options: Authority & Pick<CliTextOptions, "model">,
	cancellation: AbortSignal,
): Promise<AnnotationCompletion> {
	const { scope, modelKey, check, requireCreation } = source;
	const { entries, model, signal } = options;
	const { cwd, agentId } = scope;
	const question = note.turns.at(-1)?.question;
	const messageId = note.requestKey;
	if (!question || !messageId) throw new Error("Missing annotation identity");
	const lifetime = AbortSignal.any([signal, cancellation, AbortSignal.timeout(180000)]);
	const detail = mainT("runtime.annotationScope", { cwd, model: modelKey, endpoint: model.baseUrl, question });
	if (!(await options.confirm(detail, lifetime))) throw new Error("Annotation declined");
	lifetime.throwIfAborted();
	check();
	// Renderer 的批注 ID 不是目录授权。连同原分支、固定快照和创建时间派生私有族；
	// 不同批注的初始化也不争用同一份尚未发布的根标记。
	const subject = operationDigest(["annotation-v1", scope.subject, scope.revision, scope.family, source.path]);
	const family = operationDigest([subject, note.id, note.entryId, note.quote, note.createdAt, note.context]);
	const directory = join(dirname(source.familyPath), ".annotations", family);
	const binding = textBinding({
		entries,
		directory,
		executionMode: "sandbox",
		model,
		scope: { cwd, agentId, subject, family, revision: "annotation-text-v1" },
		leases: new Map([[family, signal]]),
		proxy: options.proxy,
		useProxy: options.useProxy,
		// Completions 和推理策略需按项目文本合同校验。监督器不接收动态族解析器，只交付上面的单族。
		projectFamilies: model.api !== "openai-responses" || model.reasoning ? true : undefined,
		desktopInstructions: ANNOTATION_SYSTEM_PROMPT,
		async resolveCredential(request) {
			check();
			lifetime.throwIfAborted();
			const value = await options.resolveCredential(AbortSignal.any([request, lifetime]));
			lifetime.throwIfAborted();
			check();
			return value;
		},
	});
	const reader = managedDirectoryReader(entries, lifetime);
	const query = () => ({ directory, binding: { cwd, agentId, revision: binding.scope.revision }, families: [family] });
	const fresh = !replay && note.turns.length === 1;
	if (fresh) requireCreation();
	if ((await reader.read({ kind: "prepare", create: fresh }, query)) !== true)
		throw new Error("Unverified annotation root");
	const reserved = await reader.read<boolean>({ kind: "reserved", id: family }, query);
	if (!reserved && !fresh) throw new UnconfirmedAnnotation("Missing annotation family");
	const path = join(directory, `${operationDigest(family)}.pi`, "session.sqlite");
	check();
	const group = createDurableProcesses({
		scope: binding.scope,
		leaseSignal: binding.leaseSignal,
		host: { entry: join(entries, "text-host.mjs"), args: binding.args },
		worker: { entry: join(entries, "text-worker.mjs"), args: binding.args },
		hostInput: binding.hostInput,
		workerInput: binding.workerInput,
	});
	let control: RuntimeHostSessionAssembly["corePorts"]["turnControl"] | undefined;
	const runtime = new RuntimeHost({
		sessionBackend: {
			async createAssembly(request) {
				const assembly = await group.backend.createAssembly(request);
				control = assembly.corePorts.turnControl;
				return assembly;
			},
		},
	});
	let submitted = false;
	try {
		try {
			await group.start();
			lifetime.throwIfAborted();
			check();
			if (!reserved) requireCreation();
			const session = await runtime.createConversation({
				sessionId: family,
				cwd,
				executionMode: "sandbox",
				sessionPath: reserved ? path : undefined,
			});
			if (session.sessionPath !== path) throw new Error("Unexpected annotation family");
			const input = {
				messageId,
				text:
					note.turns.length === 1
						? JSON.stringify({ referenceConversation: note.context, quotedPassage: note.quote, question })
						: question,
				...(binding.reasoning && { modelKey, reasoning: binding.reasoning.default }),
			};
			let streamed = "";
			session.subscribe((event) => {
				if (!lifetime.aborted && event.channel === "assistant" && event.type === "text_delta") {
					streamed += event.delta;
					onText(streamed);
				}
			});
			check();
			lifetime.throwIfAborted();
			// 传输失联后只能查询；即使键不存在，也不能将用户的“重试”解释成新授权的派发。
			submitted = true;
			const result = replay
				? await control?.replayPrompt?.(input)
				: await runtime.promptWhenAvailable(family, input, lifetime);
			check();
			if (result?.status === "cancelled" || result?.status === "failed")
				throw new AnnotationTerminalFailure(result.status);
			if (result?.status !== "completed" || !result.turnId) throw new Error("Missing annotation receipt");
			const rows = session.readHistory().filter((row) => row.type === "message" && row.turnId === result.turnId);
			const [user, reply] = rows;
			if (
				rows.length !== 2 ||
				user?.type !== "message" ||
				user.message.role !== "user" ||
				user.messageId !== messageId ||
				reply?.type !== "message" ||
				reply.message.role !== "assistant" ||
				`${reply.message.provider}/${reply.message.model}` !== modelKey
			)
				throw new Error("Unverified annotation response");
			const { content, stopReason, usage } = reply.message;
			if (stopReason !== "stop" && stopReason !== "length") throw new Error("Invalid annotation response");
			return {
				answer: content
					.filter((block) => block.type === "text")
					.map((block) => block.text)
					.join(""),
				stopReason,
				usage: { input: usage.input, output: usage.output, totalTokens: usage.totalTokens },
			};
		} finally {
			try {
				await runtime.close();
			} finally {
				await group.close();
			}
		}
	} catch (error) {
		if (submitted && !(error instanceof AnnotationTerminalFailure))
			throw new UnconfirmedAnnotation("Unconfirmed annotation receipt", { cause: error });
		throw error;
	}
}
