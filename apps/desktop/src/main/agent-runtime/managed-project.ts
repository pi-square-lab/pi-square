import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Worker } from "node:worker_threads";
import { type CliTextOptions, textBinding as createManagedTextBinding } from "@tengen/cli-host/durable/text-binding";
import { createCodingAgentRuntimeSessionSelection } from "@tengen/coding-agent/composition";
import type { SessionConfig } from "@tengen/runtime-core";
import { createDurableProcesses, createMixedSessionDirectory, operationDigest } from "@tengen/runtime-node/durable";
import { getModePrompt } from "../agent-modes/index.js";
import type { DesktopDurableProject } from "./durable-project.js";

/** 仅显式装配的受管项目；不会从窗口、会话内容或设置文件选择可执行入口。 */
export function createManagedDesktopProject(
	options: CliTextOptions & {
		readApproval?: { title: string; message: string };
		batch?: { systemPrompt: string; env: Record<string, string>; agent: NonNullable<SessionConfig["agent"]> };
	},
): DesktopDurableProject {
	if (options.executionMode !== "sandbox") throw new Error("Expected sandbox project");
	const { directory, entries } = options;
	const batch = options.batch && structuredClone(options.batch);
	if (batch) {
		const tmp = join(options.scope.cwd, ".tmp");
		const expected = createCodingAgentRuntimeSessionSelection({
			scenario: "batch",
			agentMode: "work",
			systemPromptAddon: batch.systemPrompt,
			enableBackgroundTasks: false,
		});
		if (
			!batch.systemPrompt.trim() ||
			options.projectRead ||
			options.leases.size !== 1 ||
			(options.workerCount ?? 1) !== 1 ||
			expected.id !== options.scope.agentId ||
			!isDeepStrictEqual(expected, batch.agent) ||
			!isDeepStrictEqual(batch.env, { TMPDIR: tmp, TEMP: tmp, TMP: tmp })
		)
			throw new Error("Invalid managed batch policy");
	}
	const binding = createManagedTextBinding(
		options,
		batch ? `${getModePrompt("work")}\n\n${batch.systemPrompt}` : undefined,
	);
	const { cwd, agentId, revision } = binding.scope;
	const ids = [...options.leases.keys()];
	const description = options.readApproval && { ...options.readApproval };
	if (binding.readTarget && (!description?.title.trim() || !description.message.trim()))
		throw new Error("Missing read approval description");
	const readers = new Set<Promise<unknown>>();
	let closed = false;
	const canAccessDurable = (id: string) => !closed && binding.canAccessDurable(id);
	// Main 的 SQLite 是兼容替身。线程只持有一次查询的授权快照，消费结果时混合目录再次查权。
	async function read<T>(request: object): Promise<T> {
		if (closed || readers.size >= 4) throw new Error("Desktop directory unavailable");
		const worker = new Worker(join(entries, "durable-directory.mjs"), {
			execArgv: [],
			env: { SystemRoot: process.env.SystemRoot },
			workerData: {
				directory,
				binding: { cwd, agentId, revision },
				families: ids.filter(canAccessDurable),
				request,
			},
		});
		const result = new Promise<T>((resolve, reject) => {
			let reply: T | undefined;
			let failed = false;
			worker.once("message", (value: T) => {
				reply = value;
			});
			worker.once("error", () => {
				failed = true;
			});
			worker.once("exit", (code) => {
				if (closed || failed || code !== 0 || reply === undefined)
					reject(new Error("Desktop directory read failed"));
				else resolve(reply);
			});
		});
		readers.add(result);
		try {
			return await result;
		} finally {
			readers.delete(result);
		}
	}
	return {
		cwd,
		directory,
		canAccessDurable,
		resolveScope: binding.resolveScope,
		batch: batch
			? {
					family: binding.scope.family,
					matches: (config) =>
						config.sessionDir === directory &&
						isDeepStrictEqual(config.agent, batch.agent) &&
						isDeepStrictEqual(config.env, batch.env),
				}
			: undefined,
		acceptsAgent: (selection) => !!batch && isDeepStrictEqual(selection, batch.agent),
		describeApproval(item) {
			if (
				!description ||
				!binding.readFile ||
				item.target !== binding.readTarget ||
				item.digest !== operationDigest({}) ||
				item.revision !== revision
			)
				return undefined;
			return {
				...description,
				toolName: "read_project_file",
				capability: "file.read",
				target: binding.readFile,
				resolvedTarget: join(cwd, binding.readFile),
			};
		},
		createDirectory: createMixedSessionDirectory,
		listDurable: (_, { activeFamilyPaths, ownershipOnly }) =>
			read({ kind: "list", activeFamilyPaths, ownershipOnly }),
		readDurable: (row) => read({ kind: "history", id: row.id, path: row.path }),
		isDurableFamilyReserved: (_, id) => read({ kind: "reserved", id }),
		connect(interactions) {
			const group = createDurableProcesses({
				scope: binding.scope,
				resolveScope: binding.resolveScope,
				leaseSignal: binding.leaseSignal,
				host: { entry: join(entries, "text-host.mjs"), args: binding.args },
				worker: { entry: join(entries, "text-worker.mjs"), args: binding.args },
				workerCount: options.workerCount,
				workerInput: binding.workerInput,
				hostInput: binding.hostInput,
				interactions,
			});
			return {
				...group,
				async close() {
					closed = true;
					await Promise.allSettled([...readers]);
					await group.close();
				},
			};
		},
	};
}
