import { randomUUID } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import {
	type CliTextOptions,
	type KnowledgePlan,
	knowledgeNames,
	knowledgeTarget,
} from "@pi-square/cli-host/durable/text-binding";
import type { KnowledgeProcessingUsage } from "@pi-square/coding-agent/composition";
import { buildProcessingPrompt, processingRecordsCwd, type RawsDiff } from "@pi-square/runtime-knowledge";
import { operationDigest } from "@pi-square/runtime-node/durable";
import { createAsyncExecutionGate } from "@pi-square/runtime-tools";
import { DesktopRuntimeHost } from "../agent-runtime/desktop-runtime-host.js";
import { createManagedDesktopProject } from "../agent-runtime/managed-project.js";
import { mainT } from "../i18n/index.js";
import { publishKnowledgeRecord } from "./managed-records.js";

/** 仅主进程签发；知识设置、模型正文和历史均不能配置能力。 */
export interface KnowledgeAuthority
	extends Pick<CliTextOptions, "entries" | "model" | "resolveCredential" | "proxy" | "useProxy"> {
	readonly root: string;
	readonly subject: string;
	readonly signal: AbortSignal;
	readonly authorize: (plan: Readonly<KnowledgePlan>, modelKey: string) => AbortSignal | undefined;
}

// 只允许原授权查询本轮已派发的单批身份；不列目录，不让读者将损坏或不可见的旧轮误判为在写。
const running = new WeakMap<AbortSignal, { root: string; family: string }>();
export function activeKnowledgeFamily(signal: AbortSignal, root: string) {
	const batch = running.get(signal);
	return !signal.aborted && batch?.root === root ? batch.family : undefined;
}

export async function runManagedKnowledgeRound(
	authority: KnowledgeAuthority,
	options: {
		root: string;
		cwd: string;
		sessionDir: string;
		modelKey: string;
		reasoningLevel?: string;
		batches: readonly RawsDiff[];
		signal: AbortSignal;
		runBatches(run: (index: number) => Promise<void>): Promise<void>;
		usage(usage: KnowledgeProcessingUsage): void;
	},
) {
	const { root, cwd, sessionDir, modelKey, batches, signal } = options;
	const { entries, subject, resolveCredential, useProxy } = authority;
	const model = structuredClone(authority.model);
	const proxy = structuredClone(authority.proxy);
	if (
		root !== authority.root ||
		cwd !== processingRecordsCwd(root) ||
		sessionDir !== join(cwd, ".pi-square", "sessions") ||
		(await realpath(root)) !== root ||
		(await realpath(cwd)) !== cwd ||
		modelKey !== `${model.provider}/${model.id}` ||
		(options.reasoningLevel !== undefined && options.reasoningLevel !== "off")
	)
		throw new Error(mainT("runtime.knowledgeUnavailable"));
	const prompts = batches.map((batch) => buildProcessingPrompt(batch, root));
	const plan: KnowledgePlan = {
		root,
		batches: batches.map((batch, i) => ({
			family: randomUUID(),
			promptDigest: operationDigest(prompts[i]),
			sources: [
				...batch.added.map(({ raw: { source, source_path, source_hash } }) => ({
					source,
					source_path,
					source_hash,
				})),
				...batch.changed.map(({ source, source_path, id, newHash, oldHash }) => ({
					source,
					source_path,
					id,
					source_hash: newHash,
					oldHash,
				})),
			],
		})),
	};
	if (signal.aborted) return authority.signal;
	authority.signal.throwIfAborted();
	const grant = authority.authorize(structuredClone(plan), modelKey);
	if (!(grant instanceof AbortSignal) || grant.aborted) throw new Error(mainT("runtime.knowledgeUnavailable"));
	const lease = AbortSignal.any([authority.signal, grant]);
	lease.throwIfAborted();
	const lifetime = AbortSignal.any([signal, lease]);
	const roundId = plan.batches[0].family;
	// 单轮独立目录，首次创建即为开通依据。旧收据与未确认的记录不因后续轮次而复用。
	const directory = join(sessionDir, roundId);
	const active = new Map<string, { digest: string; turnId?: string }>();
	const durable = createManagedDesktopProject({
		entries,
		model,
		resolveCredential,
		proxy,
		useProxy,
		directory,
		executionMode: "sandbox",
		scope: { cwd, subject, revision: roundId, agentId: "coding-agent", family: roundId },
		leases: new Map(plan.batches.map(({ family }) => [family, lease])),
		knowledge: {
			plan,
			verify(item, ctx) {
				const batch = active.get(ctx.family);
				if (
					!batch ||
					lifetime.aborted ||
					ctx.signal.aborted ||
					item.messageId !== ctx.family ||
					item.digest !== batch.digest
				)
					return { accepted: false };
				if (item.phase === "claim") {
					if (batch.turnId) return { accepted: false };
					batch.turnId = item.turnId;
				}
				return {
					accepted:
						batch.turnId === item.turnId &&
						(item.phase !== "operation" ||
							knowledgeNames.some((name) => knowledgeTarget(item.revision, name) === item.operation.target)),
				};
			},
		},
	});
	await mkdir(sessionDir, { recursive: true, mode: 0o700 });
	if ((await realpath(sessionDir)) !== sessionDir) throw new Error("Invalid knowledge storage root");
	await mkdir(directory, { mode: 0o700 });
	lease.throwIfAborted();
	await durable.prepareDirectory(true);
	lease.throwIfAborted();
	await publishKnowledgeRecord(directory, plan);
	const runtime = new DesktopRuntimeHost({
		durable,
		sessionBackend: {
			async createAssembly() {
				throw new Error("Knowledge fallback prohibited");
			},
		},
		decoratePromptRequest: async (_, request) => request,
	});
	const opening = createAsyncExecutionGate(1);
	let failure: { error: unknown } | undefined;
	try {
		// 目录准入串行，模型与工具仍按用户并发度执行。首族建立全轮共享的物理收据库。
		await options.runBatches(async (index) => {
			const { family, promptDigest } = plan.batches[index];
			try {
				await opening.run(async () => {
					if (!lifetime.aborted)
						await runtime.createSession({
							cwd,
							sessionId: family,
							sessionDir: directory,
							executionMode: "sandbox",
						});
				});
				if (lifetime.aborted) return;
				const batch: { digest: string; turnId?: string } = { digest: promptDigest };
				active.set(family, batch);
				// 观察流重订只保证已提交消息边界；usage.update 可能在缺口内被合并。
				const unsubscribe = runtime.subscribe(family, (event) => {
					if (
						event.type !== "conversation.message.appended" ||
						event.message.role !== "assistant" ||
						event.turnId !== batch.turnId
					)
						return;
					const { input, output, cacheRead, cacheWrite, cost } = event.message.usage;
					options.usage({
						inputTokens: input,
						outputTokens: output,
						cacheReadTokens: cacheRead,
						cacheWriteTokens: cacheWrite,
						costTotal: cost.total,
					});
				});
				try {
					if (plan.batches.length === 1) running.set(authority.signal, { root, family });
					const result = await runtime.promptWhenAvailable(
						family,
						{ messageId: family, text: prompts[index], modelKey },
						lifetime,
					);
					if (lifetime.aborted) return;
					if (result.status !== "completed" || !batch.turnId || result.turnId !== batch.turnId)
						throw new Error(result.error?.message ?? "Knowledge processing turn failed");
				} finally {
					if (running.get(authority.signal)?.family === family) running.delete(authority.signal);
					active.delete(family);
					unsubscribe();
				}
			} catch (error) {
				if (!signal.aborted) throw error;
			}
		});
		lease.throwIfAborted();
	} catch (error) {
		failure = { error };
	}
	try {
		await runtime.close();
	} catch (error) {
		// 硬撤权可能先断开 turn.release。只重试原关闭计划未完成的步骤，绝不重发任务。
		const errors: unknown[] = failure ? [failure.error, error] : [error];
		try {
			await runtime.close();
		} catch (retry) {
			errors.push(retry);
		}
		throw new AggregateError(errors, "Knowledge session teardown interrupted");
	}
	if (failure) throw failure.error;
	// 写者退出后，批次租约仍需覆盖控制器解锁、收尾与失败账写入。
	lease.throwIfAborted();
	return lease;
}
