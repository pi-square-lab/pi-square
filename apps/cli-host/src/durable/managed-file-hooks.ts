import { wrapRuntimeToolsWithEcosystemHooks } from "@pi-square/coding-agent/hooks";
import {
	claudeCodeHookProfile,
	emptyHookDispatchOutcome,
	type HookRequest,
	mapToolToClaude,
} from "@pi-square/ecosystem-adapter";
import type { RuntimeToolDefinition } from "@pi-square/runtime-core/kernel";
import {
	createOperationHost,
	type DurableProcessScope,
	type OperationHostOptions,
	type OperationIdentity,
	type OperationOutcome,
	operationDigest,
} from "@pi-square/runtime-node/durable";
import { runManagedHook } from "./managed-submit-hook.js";
import { type FileHookGrant, fileHookVersion, projectTools, type textScope } from "./text-binding.js";

type ToolEvent = Extract<HookRequest, { eventName: "PreToolUse" | "PostToolUse" | "PostToolUseFailure" }>;

/** 外层收据归原调用；内部文件键永远不作为可派发的 Worker 请求暴露。 */
export function managedFileHooks(binding: ReturnType<typeof textScope>, grant: FileHookGrant | undefined) {
	const version = binding.fileHookDigest;
	if (!grant && !version) return;
	if (
		!grant ||
		!version ||
		binding.fileHookTool !== grant.tool ||
		fileHookVersion(binding.scope.cwd, grant) !== version
	)
		throw new Error("File Hook version mismatch");
	const entry = projectTools(binding).get(grant.tool);
	if (!entry) throw new Error("Missing file Hook capability");
	const { accepts } = entry;
	const programs = grant;
	const valid = () => fileHookVersion(binding.scope.cwd, grant) === version;
	return {
		target: entry.target,
		async execute(
			session: DurableProcessScope,
			epoch: number,
			key: OperationIdentity,
			input: unknown,
			signal: AbortSignal,
			physical: OperationHostOptions,
		): Promise<OperationOutcome> {
			if (!valid() || !entry.accepts(input) || key.target !== entry.target || !input || typeof input !== "object")
				return { status: "failed" };
			const base = {
				sessionId: session.family,
				cwd: session.cwd,
				model: binding.model.id,
				transcriptPath: null,
				permissionMode: "default" as const,
				turnId: key.taskId,
				toolUseId: key.callId,
				tool: mapToolToClaude({ hostName: grant.tool, kind: "function" }),
			};
			let uncertain = false;
			let physicalFailed = false;
			let stopped = false;
			let failureFeedback: string | undefined;
			async function dispatch(event: ToolEvent) {
				const program = programs[event.eventName];
				if (!program) return emptyHookDispatchOutcome();
				if (!valid()) throw new Error("File Hook retired");
				const outcome = await runManagedHook(program, event, signal);
				stopped = outcome.shouldStop;
				if (outcome.status !== "Completed" || outcome.shouldStop || outcome.shouldBlock)
					throw new Error("File Hook denied");
				if (outcome.updatedToolInput !== undefined && !accepts(outcome.updatedToolInput))
					throw new Error("Invalid updated input");
				return { ...claudeCodeHookProfile.aggregate(event, [outcome]), runs: [] };
			}
			const tool: RuntimeToolDefinition = {
				...entry.definition,
				async execute(request) {
					signal.throwIfAborted();
					if (!valid() || !accepts(request.input)) throw new Error("Invalid final input");
					const id = `file:${operationDigest([key.operationId, version])}`;
					const file = createOperationHost({ ...physical, ...session, epoch, signal });
					uncertain = true;
					try {
						const receipt = await file.start(
							{ ...key, operationId: id, taskId: id, digest: operationDigest(request.input) },
							request.input,
						);
						if (receipt.status !== "succeeded" && receipt.status !== "failed" && receipt.status !== "cancelled")
							throw new Error("Unresolved file");
						uncertain = false;
						if (receipt.status !== "succeeded") {
							physicalFailed = true;
							throw new Error("Managed file operation failed");
						}
						return { content: [{ type: "text", text: receipt.output ?? receipt.status }] };
					} finally {
						file.close();
					}
				},
			};
			const wrapped = wrapRuntimeToolsWithEcosystemHooks(
				new Map([[tool.name, tool]]),
				{
					runPreToolUse: (_id, _tool, toolInput) => dispatch({ ...base, eventName: "PreToolUse", toolInput }),
					runPostToolUse: (_id, _tool, toolInput, toolResponse) =>
						dispatch({ ...base, eventName: "PostToolUse", toolInput, toolResponse }),
					async runPostToolUseFailure(_id, _tool, toolInput) {
						if (!physicalFailed || signal.aborted) return emptyHookDispatchOutcome();
						const outcome = await dispatch({
							...base,
							eventName: "PostToolUseFailure",
							toolInput,
							error: "Managed file operation failed",
						});
						if (!outcome.additionalContexts.length) failureFeedback = outcome.feedbackMessage;
						return outcome;
					},
					async recordAdditionalContexts(contexts) {
						if (contexts.length) throw new Error("Unsupported file Hook context");
					},
				},
				{ authorize: async ({ input }) => !signal.aborted && valid() && entry.accepts(input) },
			).get(tool.name)!;
			try {
				const result = await wrapped.execute({
					sessionId: session.family,
					turnId: key.taskId,
					toolCallId: key.callId,
					input: Object.fromEntries(Object.entries(input)),
					signal,
				});
				const output = result.content[0];
				if (result.isError || output?.type !== "text" || result.content.length !== 1 || !valid())
					return { status: "failed" };
				return { status: "succeeded", output: output.text };
			} catch {
				// 不让回读失败、进程消失或取消把无法确认的文件效果结算成失败。
				if (uncertain || signal.aborted) return { status: "unknown" };
				if (stopped) return { status: "cancelled" };
				return { status: "failed", output: failureFeedback };
			}
		},
	};
}
