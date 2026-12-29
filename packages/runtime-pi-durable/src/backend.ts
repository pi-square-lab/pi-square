import type { RuntimeHostSessionBackend } from "@pi-square/runtime-core";
import { assemble, type DurableBackendOptions } from "./ports.js";
import { queueCommands } from "./queue-commands.js";
import { createControl } from "./queue-control.js";
import { DurableSession } from "./session.js";
import { acquireFamily } from "./storage/lease.js";
import { verifySessionRoute } from "./storage/offline.js";

export function createDurableSessionBackend(options: DurableBackendOptions) {
	return {
		async createAssembly(request) {
			if (!request.sessionId || request.executionMode !== "sandbox")
				throw new Error("Expected isolated sandbox identity");
			// 目录来自宿主装配；调用方只能核对，不能覆盖它。必须在建立族预留之前拒绝错根。
			if (request.sessionDir !== undefined && request.sessionDir !== options.directory)
				throw new Error("Durable storage root mismatch");
			const { sessionId, sessionPath } = request;
			const branch = sessionPath ? options.forks?.resolve(sessionId, sessionPath) : undefined;
			if (branch && (branch.familyId === sessionId || branch.familyPath === sessionPath))
				throw new Error("Invalid Durable fork route");
			const family = await acquireFamily(
				options.directory,
				branch?.familyId ?? sessionId,
				branch?.familyPath ?? sessionPath,
				sessionPath
					? (copy, path, contextDelivery) =>
							verifySessionRoute(copy, path, sessionId, sessionPath, contextDelivery)
					: undefined,
			);
			let binding: Awaited<ReturnType<typeof options.bind>> | undefined;
			let session: DurableSession | undefined;
			let closing: Promise<void> | undefined;
			async function close() {
				const errors: unknown[] = [];
				if (session) {
					try {
						await session.stop();
					} catch (error) {
						errors.push(error);
					}
					try {
						await session.closeStorage();
						session = undefined;
					} catch (error) {
						// 未确认关闭时保留宿主绑定和排他权，重试只做未完成的关闭步骤。
						if (errors.length)
							throw new AggregateError([...errors, error], "Durable stop and storage close failed");
						throw error;
					}
				}
				try {
					await binding?.dispose();
					binding = undefined;
				} catch (error) {
					errors.push(error);
				}
				try {
					await family.release();
				} catch (error) {
					errors.push(error);
				}
				if (errors.length === 1) throw errors[0];
				if (errors.length > 1) throw new AggregateError(errors, "Durable session cleanup failed");
			}
			const dispose = () => {
				closing ??= close().catch((error) => {
					closing = undefined;
					throw error;
				});
				return closing;
			};
			try {
				binding = await options.bind(request);
				if (sessionPath !== undefined && !!binding.contextDelivery !== family.contextDelivery)
					throw new Error("Durable context delivery binding mismatch");
				if (
					binding.contextDelivery &&
					(!binding.product || !(binding.contextDelivery.signal instanceof AbortSignal))
				)
					throw new Error("Invalid Durable context delivery grant");
				binding.contextDelivery?.signal.throwIfAborted();
				const operations = binding.operations;
				if (
					operations &&
					(branch || operations.sessionId !== undefined) &&
					operations.sessionId !== request.sessionId
				)
					throw new Error("Fork requires independent resource bindings");
				if (
					binding.sessionId !== request.sessionId ||
					!binding.revision ||
					(binding.read ? binding.read.name !== "read" : !binding.product) ||
					(binding.internalInput && !binding.product) ||
					(request.agent && request.agent.id !== binding.agentId) ||
					(request.cwd && request.cwd !== binding.cwd)
				) {
					throw new Error("Invalid Durable host binding");
				}
				session = new DurableSession(family.path, binding, options.forks, branch ? request.sessionPath : undefined);
				const requestedModel = request.model && `${request.model.provider}/${request.model.id}`;
				const rows = await session.open(request.sessionPath !== undefined, requestedModel);
				if (request.sessionPath === undefined) await family.publish(!!binding.contextDelivery);
				const control = createControl(session);
				session.queue.commands = queueCommands(session, control);
				binding.attachControl?.(control);
				binding.attachSession?.(session);
				return assemble(session, dispose, rows);
			} catch (error) {
				try {
					await dispose();
				} catch (cleanup) {
					const failures = [error, cleanup];
					// 装配尚未返回，宿主无从重试 dispose。仅补一次未确认的存储关闭，
					// 不重新准入、取消或启动工作，仍向调用者报告原始故障。
					if (session) {
						try {
							await dispose();
						} catch (retryError) {
							failures.push(retryError);
							if (session) family.retainRollback(dispose);
						}
					}
					throw new AggregateError(failures, "Durable assembly rollback failed");
				}
				throw error;
			}
		},
	} satisfies RuntimeHostSessionBackend;
}
