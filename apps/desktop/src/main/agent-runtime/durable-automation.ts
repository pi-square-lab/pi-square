import { isDeepStrictEqual } from "node:util";
import { automationIdentity } from "@pi-square/cli-host/durable/text-binding";
import type {
	PromptRequest,
	RuntimeSessionTurnControl,
	RuntimeTurnPrompt,
	RuntimeTurnPromptOutcome,
} from "@pi-square/runtime-core";
import type { DurableHandlers, DurableParams, DurableProcessScope } from "@pi-square/runtime-node/durable";
import type { ScheduledTask } from "../../shared/automation.js";

interface Run {
	readonly task: ScheduledTask;
	readonly recordId: string;
	readonly trigger: "manual" | "schedule";
}

/** 仅由受信装配提供。原任务、普通消息或历史记录都不代表完全访问授权。 */
interface Grant {
	readonly family: string;
	readonly executionMode: "full-access";
	readonly signal: AbortSignal;
	readonly createFile?: string;
	readonly release?: () => void;
	readonly onSuccess?: (bound: ScheduledTask) => void;
}
type Select = () => Promise<{ id: string; release?: () => void }>;
export type AutomationAuthority = (
	run: Run & { modelKey: string },
	select: Select | undefined,
	cancelled: AbortSignal,
) => Grant | undefined | Promise<Grant | undefined>;

type Verify = NonNullable<DurableHandlers["turn.verify"]>;

export function bindAutomation(
	authorize: AutomationAuthority,
	modelKey: string,
	binding: {
		resolveScope(id: string): DurableProcessScope | undefined;
		canAccessDurable(id: string): boolean;
		outputs: readonly { file: string; target: string }[];
	},
) {
	// 只保留活跃请求的核验闭包，没有可重放的提交队列或凭据。
	const pending = new Map<string, Verify>();
	// 运行记录 ID、正文和消息元数据均可见。只认 Scheduler 本次提交的进程内信号，且不把它序列化。
	const submissions = new WeakMap<AbortSignal, { family: string; digest: string }>();
	const verify: Verify = (request, context) =>
		pending.get(request.messageId)?.(request, context) ?? { accepted: false };
	return {
		verify,
		guard(family: string, control: RuntimeSessionTurnControl): RuntimeSessionTurnControl {
			function check(request: RuntimeTurnPrompt, signal?: AbortSignal) {
				const expected = signal && submissions.get(signal);
				if (expected && signal) {
					submissions.delete(signal);
					if (
						!signal.aborted &&
						family === expected.family &&
						automationIdentity(
							Object.fromEntries(Object.entries(request).filter(([, value]) => value !== undefined)),
						)?.digest === expected.digest
					)
						return;
				} else if (request.metadata?.unattended !== true) return;
				throw new Error("Untrusted automation submission");
			}
			return {
				...control,
				async prompt(request) {
					check(request);
					return control.prompt(request);
				},
				async promptWhenAvailable(request, signal) {
					check(request, signal);
					return control.promptWhenAvailable(request, signal);
				},
				queuePromptIfRunning:
					control.queuePromptIfRunning &&
					(async (request) => {
						check(request);
						return control.queuePromptIfRunning!(request);
					}),
			};
		},
		async prepare(
			hostConnection: (id: string) => AbortSignal | undefined,
			run: Run,
			signal: AbortSignal,
			current: () => Promise<boolean>,
			select?: Select,
		) {
			const grant = await authorize({ ...structuredClone(run), modelKey }, select, signal);
			if (!grant || grant.executionMode !== "full-access" || !(grant.signal instanceof AbortSignal))
				throw new Error("Managed automation authorization unavailable");
			const { family, createFile } = grant;
			const scope = binding.resolveScope(family);
			const target = binding.outputs.find((output) => output.file === createFile)?.target;
			if (
				!scope ||
				scope.cwd !== run.task.runTarget.projectCwd ||
				!binding.canAccessDurable(family) ||
				(createFile !== undefined && !target)
			) {
				grant.release?.();
				throw new Error("Invalid automation binding");
			}
			const lifetime = AbortSignal.any([signal, grant.signal]);
			if (lifetime.aborted) grant.release?.();
			lifetime.throwIfAborted();
			const messageId = run.recordId;
			let issued = false;
			return {
				family,
				signal: lifetime,
				release: grant.release,
				onSuccess: grant.onSuccess,
				async submit(
					request: PromptRequest,
					send: (input: PromptRequest, signal: AbortSignal) => Promise<RuntimeTurnPromptOutcome>,
				) {
					const slot = hostConnection(family);
					if (!slot || slot.aborted) throw new Error("Missing automation connection");
					const { reasoning, ...base } = request;
					const input = {
						...base,
						...(reasoning !== undefined && reasoning !== "off" ? { reasoning } : {}),
						modelKey: request.modelKey ?? modelKey,
						messageId,
					};
					const identity = automationIdentity(input);
					if (
						issued ||
						!identity ||
						identity.modelKey !== modelKey ||
						request.metadata?.automationTaskId !== run.task.id ||
						pending.has(messageId)
					)
						throw new Error("Unsupported automation input");
					issued = true;
					let claimed: { turnId: string; connection: AbortSignal } | undefined;
					let operation: Extract<DurableParams<"turn.verify">, { phase: "operation" }>["operation"] | undefined;
					const check: Verify = async (item, context) => {
						const connection = context.connection;
						if (
							connection !== slot ||
							context.family !== family ||
							item.revision !== scope.revision ||
							item.digest !== identity.digest ||
							lifetime.aborted ||
							!(await current()) ||
							lifetime.aborted ||
							context.signal.aborted ||
							connection.aborted ||
							pending.get(messageId) !== check ||
							!binding.canAccessDurable(family) ||
							!isDeepStrictEqual(binding.resolveScope(family), scope)
						)
							return { accepted: false };
						if (item.phase === "claim") {
							if (claimed) return { accepted: false };
							claimed = { connection, turnId: item.turnId };
						} else if (claimed?.connection !== connection || claimed.turnId !== item.turnId)
							return { accepted: false };
						if (item.phase === "operation") {
							if (
								item.operation.target !== target ||
								(operation && !isDeepStrictEqual(operation, item.operation))
							)
								return { accepted: false };
							operation = item.operation;
						}
						return { accepted: true };
					};
					lifetime.throwIfAborted();
					const submitSignal = AbortSignal.any([lifetime, slot]);
					submissions.set(submitSignal, { family, digest: identity.digest });
					pending.set(messageId, check);
					try {
						const result = await send(input, submitSignal);
						if (!(await current()) || slot !== hostConnection(family) || !binding.canAccessDurable(family))
							throw new Error("Automation authorization retired");
						lifetime.throwIfAborted();
						if (
							!claimed ||
							result.turnId !== claimed.turnId ||
							result.status === "queued" ||
							result.status === "handled"
						)
							throw new Error("Unconfirmed automation turn");
						return result;
					} finally {
						submissions.delete(submitSignal);
						pending.delete(messageId);
					}
				},
			};
		},
	};
}

export type ManagedAutomation = Awaited<ReturnType<ReturnType<typeof bindAutomation>["prepare"]>>;
