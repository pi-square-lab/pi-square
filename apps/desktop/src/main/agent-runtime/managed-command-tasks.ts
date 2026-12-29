import {
	CODING_AGENT_BACKGROUND_TASK_KILL,
	CODING_AGENT_BACKGROUND_TASK_OUTPUT,
	CODING_AGENT_BACKGROUND_TASKS_CLEAR_FINISHED,
	CODING_AGENT_BACKGROUND_TASKS_OBSERVATION,
	CODING_AGENT_BACKGROUND_TASKS_READ,
} from "@pi-square/coding-agent/session-extensions";
import {
	mapRuntimeSessionObservationEvent,
	type RuntimeHostSessionAssembly,
	type RuntimeHostSessionBackend,
	type RuntimeSessionExtensionHost,
	type SessionEvent,
} from "@pi-square/runtime-core";
import {
	type SessionExtensionEndpointToken,
	sessionExtensionObservation,
} from "@pi-square/runtime-core/session-extensions";
import {
	type createDurableProcesses,
	type DurableHandlers,
	type DurableParams,
	operationDigest,
} from "@pi-square/runtime-node/durable";
import type { BackgroundCommandSnapshot } from "@pi-square/runtime-tools";

type Task = DurableParams<"command.changed">;
type Group = Pick<ReturnType<typeof createDurableProcesses>, "hostConnection" | "commandTask">;

// 物理命令在 Host，只有本机控制端可取回结果；不向 Worker 或模型注册读取能力。
export function managedCommandTasks(verify: () => void) {
	const listeners = new WeakMap<AbortSignal, { changed(task: Task): void; canHandoff(): boolean }>();
	const handlers: DurableHandlers = {
		"command.changed"(task, { connection }) {
			const listener = connection && listeners.get(connection);
			if (!listener) return { accepted: false };
			listener.changed(task);
			return { accepted: true };
		},
	};
	async function bind(assembly: RuntimeHostSessionAssembly, group: Group): Promise<RuntimeHostSessionAssembly> {
		const {
			lifecycle: { sessionId },
			corePorts,
			extensionHost: original,
		} = assembly;
		const connection = group.hostConnection(sessionId);
		const cwd = assembly.workspaceView.readWorkingDirectory();
		if (!connection || !cwd) throw new Error("Missing command connection");
		const tasks = new Map<string, Task>();
		const subscribers = new Set<(event: SessionEvent) => void>();
		const current = () => !connection.aborted && group.hostConnection(sessionId) === connection;
		const local = new Set<string>();
		const cleared = new Set<string>();
		// 原始调用与成功的工具提交必须同在当前支。恢复只查状态，绝不请求输出。
		function receipts() {
			const calls = new Map<string, Record<string, unknown>>();
			const committed = new Map<string, DurableParams<"command.inspect"> & { command: string }>();
			for (const msg of corePorts.stateReader.readMessages()) {
				if (msg.role === "assistant") {
					calls.clear();
					for (const part of msg.content)
						if (part.type === "toolCall" && part.name === "start_project_command")
							calls.set(part.id, part.arguments);
				}
				if (msg.role !== "toolResult" || msg.isError || msg.toolName !== "start_project_command") continue;
				const details = msg.details;
				const args = calls.get(msg.toolCallId);
				if (
					!args ||
					typeof args.command !== "string" ||
					!details ||
					typeof details !== "object" ||
					!("status" in details) ||
					details.status !== "succeeded" ||
					!("operationId" in details) ||
					typeof details.operationId !== "string" ||
					!("taskId" in details) ||
					typeof details.taskId !== "string" ||
					!("digest" in details) ||
					typeof details.digest !== "string"
				)
					continue;
				const digest = operationDigest({ command: args.command, timeout: Number(args.timeout) });
				if (digest === details.digest)
					committed.set(details.operationId, {
						command: args.command,
						operationId: details.operationId,
						callId: msg.toolCallId,
						taskId: details.taskId,
						digest,
					});
			}
			return committed;
		}
		async function restore() {
			verify();
			const existing = new Set([...tasks.values()].map((t) => t.operationId));
			for (const { command, ...ref } of [...receipts().values()].slice(-32)) {
				if (existing.has(ref.operationId) || cleared.has(ref.operationId)) continue;
				const { cleared: hidden, ...task } = await group.commandTask(
					sessionId,
					connection!,
					"command.inspect",
					ref,
				);
				verify();
				if (hidden) cleared.add(ref.operationId);
				else tasks.set(task.id, { ...task, command, callId: ref.callId });
			}
		}
		const read = (): BackgroundCommandSnapshot[] => {
			if (!current() || !tasks.size) return [];
			const committed = receipts();
			return [...tasks.values()]
				.filter((task) => task.status === "running" || committed.get(task.operationId)?.callId === task.callId)
				.map((task) => ({
					id: task.id,
					command: task.command,
					cwd,
					outputFile: "",
					tail: "",
					toolCallId: task.callId,
					status: task.status,
					startedAt: task.startedAt,
					endedAt: task.endedAt,
					exitCode: undefined,
					...(local.has(task.id) &&
						(task.status === "completed" || task.status === "failed") && { manualOutput: true as const }),
				}));
		};
		const observation = () => ({
			source: "extension" as const,
			...sessionExtensionObservation(CODING_AGENT_BACKGROUND_TASKS_OBSERVATION, read()),
		});
		let last = "[]";
		function publish() {
			const event = observation();
			const next = JSON.stringify(event.payload);
			if (last === next) return;
			last = next;
			const update = mapRuntimeSessionObservationEvent(sessionId, event);
			for (const listener of subscribers) listener(update);
		}
		listeners.set(connection, {
			canHandoff: () => current() && ![...tasks.values()].some((task) => task.status === "running"),
			changed(task) {
				if (!current()) throw new Error("Retired command");
				verify();
				local.add(task.id);
				tasks.set(task.id, task);
				publish();
			},
		});
		connection.addEventListener(
			"abort",
			() => {
				tasks.clear();
				listeners.delete(connection);
				publish();
			},
			{ once: true },
		);
		await restore();
		last = JSON.stringify(read());
		const tokens = [
			CODING_AGENT_BACKGROUND_TASKS_READ,
			CODING_AGENT_BACKGROUND_TASKS_CLEAR_FINISHED,
			CODING_AGENT_BACKGROUND_TASK_KILL,
			CODING_AGENT_BACKGROUND_TASK_OUTPUT,
		];
		async function refreshHistory() {
			publish();
			if (current()) {
				await restore();
				publish();
			}
		}
		const extensionHost: RuntimeSessionExtensionHost = {
			hasEndpoint: (token) => current() && (tokens.some((t) => token === t) || !!original?.hasEndpoint(token)),
			readInitialObservations: () => [...(original?.readInitialObservations() ?? []), observation()],
			invokeSync(token, input) {
				if (!original || tokens.some((t) => token === t))
					throw new Error("Synchronous command control unavailable");
				return original.invokeSync(token, input);
			},
			async invoke<Input, Output>(
				token: SessionExtensionEndpointToken<Input, Output>,
				input: Input,
				signal?: AbortSignal,
			): Promise<Output> {
				if (!tokens.some((t) => token === t)) {
					if (!original) throw new Error("Unknown project control");
					return original.invoke(token, input, signal);
				}
				signal?.throwIfAborted();
				verify();
				if (!current()) throw new Error("Retired command");
				const rows = read();
				if (token === CODING_AGENT_BACKGROUND_TASKS_READ) return rows as Output;
				if (token === CODING_AGENT_BACKGROUND_TASKS_CLEAR_FINISHED) {
					const ids = rows.filter((r) => r.status !== "running").map((r) => r.id);
					for (let i = 0; i < ids.length; i += 32) {
						const batch = ids.slice(i, i + 32);
						if (!(await group.commandTask(sessionId, connection, "command.clear", { ids: batch })).accepted)
							throw new Error("Command cleanup unavailable");
						for (const id of batch) {
							const task = tasks.get(id);
							if (task) cleared.add(task.operationId);
							local.delete(id);
							tasks.delete(id);
						}
					}
					publish();
					return ids.length as Output;
				}
				if (!input || typeof input !== "object" || !("taskId" in input) || typeof input.taskId !== "string")
					throw new Error("Invalid task identity");
				const id = input.taskId;
				const task = rows.find((r) => r.id === id);
				if (token === CODING_AGENT_BACKGROUND_TASK_KILL)
					return (task?.status === "running" &&
						(await group.commandTask(sessionId, connection, "command.stop", { id })).accepted) as Output;
				if (!task?.manualOutput) return undefined as Output;
				const result = await group.commandTask(sessionId, connection, "command.output", { id });
				signal?.throwIfAborted();
				verify();
				return (read().some((r) => r.id === id && r.manualOutput) ? result.output : undefined) as Output;
			},
		};
		return {
			...assembly,
			extensionHost,
			corePorts: {
				...corePorts,
				eventStream: {
					subscribe(listener) {
						const off = corePorts.eventStream.subscribe((event) => {
							listener(event);
							if (
								event.type === "conversation.message.appended" &&
								event.message.role === "toolResult" &&
								event.message.toolName === "start_project_command"
							)
								publish();
						});
						subscribers.add(listener);
						return () => {
							subscribers.delete(listener);
							off();
						};
					},
				},
			},
			historyController: {
				...assembly.historyController,
				navigateForEdit: (id) => assembly.historyController.navigateForEdit(id).finally(refreshHistory),
				switchBranch: (id) => assembly.historyController.switchBranch(id).finally(refreshHistory),
				deleteMessage: (id) => assembly.historyController.deleteMessage(id).finally(refreshHistory),
				replaceLastUserMessage: (id) =>
					assembly.historyController.replaceLastUserMessage(id).finally(refreshHistory),
				appendBranchSummary: (...args) =>
					assembly.historyController.appendBranchSummary(...args).finally(refreshHistory),
			},
		};
	}
	return {
		handlers,
		canHandoff(connection?: AbortSignal) {
			return !!connection && listeners.get(connection)?.canHandoff() === true;
		},
		wrap(backend: RuntimeHostSessionBackend, group: Group): RuntimeHostSessionBackend {
			return {
				...backend,
				async createAssembly(request) {
					const assembly = await backend.createAssembly(request);
					try {
						return await bind(assembly, group);
					} catch (error) {
						await assembly.lifecycle.dispose();
						throw error;
					}
				},
			};
		},
	};
}
