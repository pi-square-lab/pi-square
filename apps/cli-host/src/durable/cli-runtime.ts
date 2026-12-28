import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { ImHostBridge } from "@tengen/coding-agent/rpc";
import type { RuntimeHostSessionBackend, SessionExecutionMode } from "@tengen/runtime-core";
import {
	createDurableProcesses,
	createMixedSessionDirectory,
	type DurableApproval,
	type DurableContext,
	type DurableProcessScope,
	durableOwnershipRow,
} from "@tengen/runtime-node/durable";
import {
	isDurableFamilyReserved,
	listBoundDurableSessions,
	listDurableSessions,
	readBoundDurableHistory,
	readDurableHistory,
} from "@tengen/runtime-pi-durable";
import { type ImAttachment, imDelivery } from "./im-delivery.js";
import { type CliTextOptions, textBinding } from "./text-binding.js";

export interface CliDurableOptions {
	readonly executionMode: SessionExecutionMode;
	/** 本次进程组仅接受已有会话；不影响持久化修订或原格式历史导入。 */
	readonly resumeOnly?: true;
	readonly directory: string;
	readonly scope: DurableProcessScope;
	readonly workerCount?: number;
	readonly resolveScope?: (id: string) => DurableProcessScope | undefined;
	readonly host: string | URL;
	readonly worker: string | URL;
	readonly approve?: (approval: Readonly<DurableApproval>, family: string, signal: AbortSignal) => Promise<boolean>;
}

export type CliDurableRuntime = Awaited<ReturnType<typeof startCliDurableRuntime>>;
export type CliMixedDirectory = ReturnType<CliDurableRuntime["openDirectory"]>;

/** 仅受信嵌入宿主调用；进程组跨 RPC 会话复用，须在释放全部会话后由调用者关闭。 */
export async function startCliDurableRuntime(options: CliDurableOptions) {
	return launch(options);
}

/** 固定的文本能力装配，不从 RPC 请求中选取可执行入口、端点或凭据。 */
export async function startCliTextRuntime(
	options: CliTextOptions &
		Pick<CliDurableOptions, "approve" | "resumeOnly"> & {
			readonly imText?: true;
			readonly imAttachment?: ImAttachment;
		},
) {
	const { directory, entries, executionMode, resumeOnly } = options;
	if (
		resumeOnly &&
		(options.projectRead?.provision || options.projectCreate?.provision || options.imAttachment?.provision)
	)
		throw new Error("Cannot provision CLI receipts in resume-only mode");
	if (executionMode !== "sandbox") throw new Error("Durable CLI requires explicit sandbox mode");
	if (options.imText && (options.projectRead || options.projectCreate))
		throw new Error("Unsupported IM file capabilities");
	if (options.imAttachment !== undefined && (!options.imText || typeof options.approve !== "function"))
		throw new Error("IM attachment requires trusted approval");
	const delivery =
		options.imAttachment !== undefined
			? imDelivery(options.imAttachment, directory, options.scope.family)
			: undefined;
	const text = textBinding({
		...options,
		imDelivery: delivery,
		scope: options.imText
			? { ...options.scope, revision: JSON.stringify(["im-text", options.scope.revision]) }
			: options.scope,
	});
	return launch(
		{
			executionMode,
			directory,
			scope: text.scope,
			resumeOnly,
			workerCount: options.workerCount,
			approve: options.projectRead || options.projectCreate || delivery ? options.approve : undefined,
			resolveScope: text.resolveScope,
			host: join(entries, "text-host.mjs"),
			worker: join(entries, "text-worker.mjs"),
		},
		text,
		options.imText,
		delivery,
	);
}

async function launch(
	options: CliDurableOptions,
	text?: ReturnType<typeof textBinding>,
	imText = false,
	delivery?: ReturnType<typeof imDelivery>,
) {
	const { directory, executionMode, resolveScope, approve, resumeOnly } = options;
	let creationPaused = resumeOnly === true;
	function requireCreation() {
		if (creationPaused) throw new Error("CLI session creation paused");
	}
	const scope = Object.freeze({ ...options.scope });
	if (executionMode !== "sandbox") throw new Error("Durable CLI requires explicit sandbox mode");
	const approvals = new Map<string, AbortController>();
	// subject 由传输层绑定，含本次租约，不能用相同 family 的上一代裁决。
	const key = (ctx: DurableContext, id: string) => JSON.stringify([ctx.subject, ctx.family, ctx.epoch, id]);
	function authorized(family: string, item: DurableApproval) {
		const binding = resolveScope ? resolveScope(family) : scope;
		return (
			binding?.family === family &&
			binding.cwd === scope.cwd &&
			binding.subject === scope.subject &&
			binding.revision === item.revision
		);
	}
	const args = text?.args ?? (() => [scope.cwd]);
	const processes = createDurableProcesses({
		scope,
		resolveScope,
		host: { entry: options.host, args },
		worker: { entry: options.worker, args },
		workerCount: options.workerCount,
		hostInput: text?.hostInput,
		leaseSignal: text?.leaseSignal,
		interactions: {
			...delivery?.handlers,
			"approval.request"(item, ctx) {
				if (
					delivery &&
					(item.target !== delivery.target ||
						!ctx.connection ||
						ctx.connection !== processes.hostConnection(ctx.family))
				)
					return { accepted: false };
				if (!approve || !authorized(ctx.family, item)) return { accepted: false };
				const id = key(ctx, item.approvalId);
				const ttl = item.deadline - Date.now();
				if (ttl <= 0 || ttl > 120_000 || approvals.has(id) || approvals.size >= 64) return { accepted: false };
				const owner = new AbortController();
				const signal = AbortSignal.any([owner.signal, ctx.signal, AbortSignal.timeout(ttl)]);
				approvals.set(id, owner);
				signal.addEventListener("abort", () => approvals.delete(id), { once: true });
				// 原 Peer 收到 accepted 后才登记可裁决请求，不能在当前处理器内同步回调。
				setImmediate(() => {
					if (signal.aborted) return;
					void decide(item, ctx, signal).finally(() => owner.abort());
				});
				return { accepted: true };
			},
			"approval.retire"(item, ctx) {
				approvals.get(key(ctx, item.approvalId))?.abort();
				return { accepted: true };
			},
		},
	});
	async function decide(item: DurableApproval, ctx: DurableContext, signal: AbortSignal) {
		let allowed = false;
		try {
			allowed =
				(await approve?.(
					Object.freeze({ ...item, ...(delivery && { preview: delivery.preview }) }),
					ctx.family,
					signal,
				)) === true && authorized(ctx.family, item);
		} catch {
			if (!signal.aborted) console.warn("CLI approval failed; denying operation");
		}
		if (signal.aborted || item.deadline <= Date.now()) return;
		try {
			const resolve = (approved: boolean) => processes.resolveApproval(item, approved, ctx.epoch, ctx.family);
			const reply = await (delivery && allowed
				? (delivery.authorize(item, ctx, () => resolve(true)) ?? resolve(false))
				: resolve(allowed));
			if (!reply.accepted) console.warn("CLI approval retired");
		} catch {
			if (!signal.aborted) console.warn("CLI approval delivery failed");
		}
	}
	if (!resumeOnly) await mkdir(directory, { recursive: true, mode: 0o700 });
	if ((text || resumeOnly) && ((await realpath(directory)) !== directory || (await realpath(scope.cwd)) !== scope.cwd))
		throw new Error("Invalid text session directory");
	await processes.start();
	return {
		executionMode,
		imText,
		textPrint: !!text && !imText,
		/** 仅停止本组后续新建准入，不撤销已交付的装配或轮次。重新开放须重启。 */
		pauseCreation() {
			creationPaused = true;
		},
		close() {
			for (const pending of approvals.values()) pending.abort();
			return processes.close();
		},
		openDirectory(cwd: string, sessionDir: string, newSessions: "kernel" | "durable") {
			if (!processes.current("host") || !processes.workerStatus().some((slot) => slot.ready))
				throw new Error("CLI process group unavailable");
			if (cwd !== scope.cwd || sessionDir !== directory) throw new Error("CLI session root mismatch");
			// 选路在模型解析之前，Kernel 则由正常的 CLI Composition 稍后创建。每个 Host 只绑定一次。
			let kernel: RuntimeHostSessionBackend | undefined;
			const mixed = createMixedSessionDirectory({
				directory,
				cwd,
				newSessions: () => {
					requireCreation();
					return newSessions;
				},
				kernel: {
					createAssembly(request) {
						if (!kernel) throw new Error("Missing CLI Kernel");
						return kernel.createAssembly(request);
					},
				},
				durable: processes.backend,
				activeFamilies: processes.activeFamilies,
				canAccessDurable: text
					? (id) =>
							!!processes.current("host") &&
							text.canAccessDurable(id) &&
							!!processes.current("worker", processes.workerIndex(id))
					: undefined,
				// CLI 仍只交付归属与排序时间。脱敏不能抹掉存储在同一副本核实的异绑定标记。
				listDurable: text
					? async (dir, options) =>
							(await listBoundDurableSessions(dir, scope, options)).map((row) => ({
								...durableOwnershipRow(row),
								bound: row.bound,
							}))
					: listDurableSessions,
				isDurableFamilyReserved,
				readDurable: (row) =>
					text
						? readBoundDurableHistory(directory, row.id, row.path, scope)
						: readDurableHistory(directory, row.id, row.path),
			});
			return {
				catalog: mixed.catalog,
				requireCreation,
				// 受管入口保留混合目录的归属与预留校验，但不为取得路由而装配旧执行器。
				workerBackend: mixed.backend,
				matchesModel: text?.matches,
				captureImBridge: delivery
					? () => {
							const connection = processes.hostConnection(scope.family);
							return (bridge: ImHostBridge) => {
								if (!connection || connection !== processes.hostConnection(scope.family))
									throw new Error("Retired IM connection");
								return delivery.bind(bridge, connection);
							};
						}
					: undefined,
				imText,
				resolveDurable: mixed.resolveDurable,
				migrateLegacy: mixed.migrateLegacy,
				bind(backend: RuntimeHostSessionBackend) {
					if (kernel) throw new Error("CLI Kernel already bound");
					kernel = backend;
					return mixed.backend;
				},
			};
		},
	};
}
