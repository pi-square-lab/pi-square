import {
	createDurableApprovalGate,
	createOperationHost,
	type DurablePeer,
	type DurableProcessScope,
	type DurableReply,
	type HostConnection,
	operationDigest,
} from "@pi-square/runtime-node/durable";
import { isDurableFamilyReserved } from "@pi-square/runtime-pi-durable";
import {
	type ProjectToolCatalog,
	type ProjectToolSurface,
	pluginInvocationWindow,
	projectToolSurface,
} from "./project-tool-surface.js";
import { projectMode, type textScope } from "./text-binding.js";

interface DynamicConnection extends HostConnection {
	surface(): ProjectToolSurface | undefined;
	frame(): DurableReply<"tools.frame"> | undefined;
	offer(names: readonly string[]): void;
}

export function isDynamicConnection(connection: HostConnection | undefined): connection is DynamicConnection {
	return !!connection && "surface" in connection;
}

export async function managedDynamic(binding: ReturnType<typeof textScope>, provision: boolean, effects = false) {
	const { dynamic, scope, directory, families, model } = binding;
	if (!dynamic || !binding.desktopText || !families) throw new Error("Invalid dynamic project");
	const models = new Set([model, ...(binding.additionalModels ?? [])].map((m) => `${m.provider}/${m.id}`));
	if (provision)
		for (const id of families)
			if (await isDurableFamilyReserved(directory, id)) throw new Error("Cannot reprovision tool receipts");
	createOperationHost({
		...scope,
		directory,
		provision,
		epoch: 1,
		currentEpoch: () => 1,
		authorize: () => false,
		async execute() {
			throw new Error("Provisioning only");
		},
	}).close();
	const approvals = createDurableApprovalGate(
		(session, item) =>
			session.revision === item.revision &&
			/^desktop:[a-f0-9]{64}$/.test(item.target) &&
			!!item.preview &&
			operationDigest(JSON.parse(item.preview)) === item.digest,
	);
	return {
		approvals,
		attach(epoch: number, control: DurablePeer, session: DurableProcessScope): DynamicConnection {
			type Bound = {
				turnId: string;
				modelKey: string;
				tools: ProjectToolCatalog["tools"];
				frame?: DurableReply<"tools.frame">;
				surface?: ProjectToolSurface;
				offered?: Set<string>;
			};
			let current: Bound | undefined;
			const selected = (target: string) =>
				current?.tools.find(
					(t) =>
						`desktop:${t.version}` === target &&
						(!current?.surface?.disclosure || current.offered?.has(t.name)) &&
						(!effects || (current?.frame && !current.frame.hidden.includes(t.name))),
				);
			const operations = createOperationHost({
				...session,
				directory,
				epoch,
				currentEpoch: () => (control.signal.aborted ? -1 : epoch),
				signal: control.signal,
				authorize: (key, action) =>
					action === "start" ? !!selected(key.target) : /^desktop:[a-f0-9]{64}$/.test(key.target),
				async approve(key, input, signal) {
					const preview = JSON.stringify(input);
					if (
						!input ||
						typeof input !== "object" ||
						Array.isArray(input) ||
						preview.length > 4096 ||
						!selected(key.target)
					)
						return false;
					return approvals.request(control, session, key, signal, preview);
				},
				async execute(key, input, signal) {
					const tool = selected(key.target);
					if (
						!tool ||
						!current ||
						signal.aborted ||
						!input ||
						typeof input !== "object" ||
						Array.isArray(input) ||
						operationDigest(input) !== key.digest
					)
						return { status: "failed" };
					// 只在操作占位、一次性参数审批及再次核验之后向原 Main 交付；失联不能推断未执行。
					const turnId = current.turnId;
					const cancel = () => {
						void control.request("tools.cancel", { ...key, turnId }).catch(() => control.close());
					};
					signal.addEventListener("abort", cancel, { once: true });
					try {
						const result = await control.request(
							"tools.invoke",
							{
								...key,
								turnId,
								name: tool.name,
								version: tool.version,
								input: Object.fromEntries(Object.entries(input)),
							},
							{ deadline: Date.now() + (dynamic === "plugin" ? pluginInvocationWindow : 120_000) },
						);
						if (result.status === "succeeded") return result.output;
						return { status: result.status === "unknown" ? "unknown" : "failed" };
					} finally {
						signal.removeEventListener("abort", cancel);
					}
				},
			});
			return {
				surface: () => current?.surface,
				offer(names) {
					if (current?.surface?.disclosure) current.offered = new Set(names);
				},
				frame: () => current?.frame,
				handlers: {
					async "tools.bind"(request) {
						if (current || !models.has(request.modelKey) || request.revision !== session.revision)
							throw new Error("Invalid tool turn");
						const active: Bound = { turnId: request.turnId, modelKey: request.modelKey, tools: [] };
						current = active;
						try {
							const result = await control.request("tools.acquire", request);
							if (current !== active || result.tools.some((t) => t.source !== dynamic))
								throw new Error("Retired tool turn");
							if (result.progressive && !projectMode(binding, session.family)?.historyTree)
								throw new Error("Unexpected tool disclosure");
							active.surface = projectToolSurface(result);
							active.tools = result.tools;
							return result;
						} catch (error) {
							// 未确认的领取不能复用同一通道；关停会触发 Main 释放旧租约。
							control.close();
							throw error;
						}
					},
					...(effects && {
						async "tools.frame"(request, context) {
							const active = current;
							if (
								!active ||
								active.turnId !== request.turnId ||
								active.modelKey !== request.modelKey ||
								request.revision !== session.revision
							)
								throw new Error("Invalid plugin frame");
							const frame = await control.request("tools.project", request, { deadline: context.deadline });
							if (
								current !== active ||
								frame.hidden.some((name) => !active.tools.some((tool) => tool.name === name))
							)
								throw new Error("Unbound plugin frame");
							active.offered = undefined;
							active.frame = frame;
							return frame;
						},
					}),
					async "tools.release"(request) {
						if (current?.turnId !== request.turnId || request.revision !== session.revision)
							return { accepted: false };
						current = undefined;
						return control.request("tools.retire", request);
					},
					"operation.start": ({ input, ...key }) => operations.start(key, input),
					"operation.get": (key, ctx) => operations.get(key, ctx.signal),
					"operation.cancel": (key) => operations.cancel(key),
				},
				close: () => operations.close(),
			};
		},
	};
}
