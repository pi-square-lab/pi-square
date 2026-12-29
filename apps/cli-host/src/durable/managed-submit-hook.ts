import { claudeCodeHookProfile, type HookRequest, NodeHookCommandExecutor } from "@pi-square/ecosystem-adapter";
import {
	createOperationHost,
	type DurableHandlers,
	type DurableParams,
	type DurablePeer,
	type DurableProcessScope,
	operationDigest,
} from "@pi-square/runtime-node/durable";
import { z } from "zod";
import { boundFileDigest, submitArgs, submitGrant, type textScope } from "./text-binding.js";

export const submitBinding = submitGrant.extend({ rootIdentity: z.string().regex(/^[a-f0-9]{64}$/) });
type Grant = z.infer<typeof submitBinding>;
type Ref = DurableParams<"turn.resource">;
type Submission = DurableParams<"turn.hook">;
export type SubmitPort = NonNullable<ReturnType<ReturnType<typeof managedSubmitHook>["attach"]>>;

async function dispatch(
	grant: Grant,
	session: DurableProcessScope,
	model: string,
	input: Submission,
	signal: AbortSignal,
) {
	const event = {
		eventName: "UserPromptSubmit" as const,
		sessionId: session.family,
		turnId: input.turnId,
		cwd: session.cwd,
		transcriptPath: null,
		model,
		permissionMode: "default" as const,
		prompt: input.prompt,
	};
	const outcome = await runManagedHook(grant.program, event, signal, grant.baseDir);
	if (outcome.status !== "Completed" || outcome.shouldStop || outcome.shouldBlock) return undefined;
	return outcome.additionalContexts;
}

export async function runManagedHook(program: string, event: HookRequest, signal: AbortSignal, baseDir?: string) {
	const executor = new NodeHookCommandExecutor({ maxOutputBytes: 16384, bindNodeLifetime: true });
	signal.throwIfAborted();
	// 不从 Skill 或 Worker 取可执行内容；只执行启动时固定的程序，不经过 Shell。
	const result = await executor.execute(
		{
			command: process.execPath,
			args: submitArgs(program),
			cwd: event.cwd,
			stdin: claudeCodeHookProfile.encodeInput(event),
			timeoutMs: 30000,
			env: {
				CLAUDE_PROJECT_DIR: event.cwd,
				...(baseDir && { CLAUDE_SKILL_DIR: baseDir, CLAUDE_PLUGIN_ROOT: baseDir }),
			},
		},
		signal,
	);
	signal.throwIfAborted();
	return claudeCodeHookProfile.interpretResult(event, result);
}

export function managedSubmitHook(binding: ReturnType<typeof textScope>, grant: Grant, shared: boolean) {
	const { directory, scope, model } = binding;
	const validRoot = () => boundFileDigest(scope.cwd, "submit") === grant.rootIdentity;
	if (!validRoot() || !binding.resolveScope(grant.family)) throw new Error("Invalid Hook binding");
	// 与原文件能力共用收据库，首次开通只允许一个所有者。
	if (!shared)
		createOperationHost({
			...scope,
			directory,
			provision: grant.provision,
			epoch: 1,
			currentEpoch: () => 1,
			authorize: () => false,
			async execute() {
				throw new Error("Provisioning only");
			},
		}).close();
	return {
		attach(epoch: number, control: DurablePeer, session: DurableProcessScope) {
			if (session.family !== grant.family) return undefined;
			let pending: Ref | undefined;
			let active: { ref: Ref; cancel: AbortController; done: Promise<unknown> } | undefined;
			const target = `hook:submit:${grant.digest}`;
			const handlers: DurableHandlers = {
				async "turn.hook"(input, context) {
					const ref = pending;
					if (
						active ||
						!ref ||
						ref.messageId !== input.messageId ||
						ref.turnId !== input.turnId ||
						input.submit !== grant.digest ||
						ref.promptDigest !== operationDigest(input.prompt)
					)
						throw new Error("Unbound submit Hook");
					pending = undefined;
					const cancel = new AbortController();
					const signal = AbortSignal.any([cancel.signal, context.signal, control.signal]);
					const key = operationDigest(["submit-v1", session.family, input.messageId]);
					const identity = {
						operationId: `hook:${key}`,
						taskId: `hook:${key}`,
						callId: "UserPromptSubmit",
						target,
						digest: operationDigest(input),
					};
					// 上下文只在本次实际执行中交付。已有收据、未决操作均不得补发或重建正文。
					let contexts: string[] | undefined;
					const host = createOperationHost({
						...session,
						directory,
						epoch,
						signal,
						currentEpoch: () => epoch,
						authorize: (item) => item.target === target && validRoot(),
						async execute(_identity, _payload, lifetime) {
							contexts = await dispatch(grant, session, model.id, input, lifetime);
							return { status: contexts ? "succeeded" : "failed" };
						},
					});
					const result = host.start(identity, input).finally(() => host.close());
					active = { ref, cancel, done: result };
					try {
						if ((await result).status !== "succeeded" || !contexts || signal.aborted)
							throw new Error("Submit Hook denied");
						return { contexts };
					} finally {
						active = undefined;
					}
				},
				"turn.cancelHook"(item) {
					if (
						!active ||
						active.ref.turnId !== item.turnId ||
						active.ref.messageId !== item.messageId ||
						item.submit !== grant.digest
					)
						return { accepted: false };
					active.cancel.abort();
					return { accepted: true };
				},
			};
			return {
				handlers,
				bind(ref: Ref, digest?: string) {
					pending = undefined;
					if (!digest) return;
					if (active || !ref.promptDigest || digest !== grant.digest || ref.name !== grant.name)
						throw new Error("Invalid submit Hook version");
					pending = ref;
				},
				clear() {
					pending = undefined;
				},
				running: () => !!active,
				async close() {
					pending = undefined;
					if (!active) return;
					active.cancel.abort();
					// 原请求负责投递操作错误；退出只等待物理调用释放，不用撤权错误阻止交锁。
					await Promise.allSettled([active.done]);
				},
			};
		},
	};
}
