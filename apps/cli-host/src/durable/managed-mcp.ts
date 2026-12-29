import { isMcpToolCallResult, preserveMcpToolResult } from "@pi-square/runtime-mcp";
import {
	createDurableApprovalGate,
	createOperationHost,
	type DurablePeer,
	type DurableProcessScope,
	type HostConnection,
	operationDigest,
} from "@pi-square/runtime-node/durable";
import { isDurableFamilyReserved } from "@pi-square/runtime-pi-durable";
import { declareMcp, type McpGrant, mcpInput, withMcpCatalog } from "./mcp-binding.js";
import type { textScope } from "./text-binding.js";

export async function managedMcp(binding: ReturnType<typeof textScope>, grant: McpGrant) {
	const { scope, directory } = binding;
	const declaration = declareMcp(grant);
	const { target, tool } = declaration;
	if (target !== binding.mcpTarget || !binding.desktopText || !binding.families)
		throw new Error("MCP binding mismatch");
	if (grant.provision) {
		for (const id of binding.families)
			if (await isDurableFamilyReserved(directory, id)) throw new Error("Cannot reprovision MCP receipts");
	}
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
	const approvals = createDurableApprovalGate(
		(session, item) =>
			session.revision === item.revision &&
			item.target === target &&
			!!item.preview &&
			operationDigest(JSON.parse(item.preview)) === item.digest,
	);
	return {
		approvals,
		attach(epoch: number, control: DurablePeer, session: DurableProcessScope): HostConnection {
			const operations = createOperationHost({
				...session,
				directory,
				epoch,
				currentEpoch: () => (control.signal.aborted ? -1 : epoch),
				signal: control.signal,
				authorize: (key) => key.target === target,
				async approve(key, input, signal) {
					if (!mcpInput(declaration, input)) return false;
					return approvals.request(control, session, key, signal, JSON.stringify(input));
				},
				async execute(key, input, signal) {
					if (!mcpInput(declaration, input) || operationDigest(input) !== key.digest) return { status: "failed" };
					let dispatched = false;
					try {
						return await withMcpCatalog(
							grant,
							AbortSignal.any([signal, AbortSignal.timeout(30000)]),
							async (tools, call) => {
								const live = tools.find((t) => t.name === tool.name);
								if (!live || declareMcp({ ...grant, tool: live }).target !== target)
									return { status: "failed" as const };
								signal.throwIfAborted();
								dispatched = true;
								const result = await call(tool.name, input);
								if (
									!isMcpToolCallResult(result) ||
									!result.content.length ||
									result.content.some((part) => part.type !== "text")
								)
									throw new Error("Unconfirmed MCP result");
								const projected = preserveMcpToolResult(result);
								const output = projected.content
									.map((part) => (part.type === "text" ? part.text : ""))
									.join("\n");
								return { status: projected.isError ? ("failed" as const) : ("succeeded" as const), output };
							},
						);
					} catch {
						// 调用前发现失败可以确认没有派发。之后即使本机取消，也不能宣称服务端没执行。
						return { status: dispatched ? "unknown" : signal.aborted ? "cancelled" : "failed" };
					}
				},
			});
			return {
				handlers: {
					"operation.start": ({ input, ...key }) => operations.start(key, input),
					"operation.get": (key, ctx) => operations.get(key, ctx.signal),
					"operation.cancel": (key) => operations.cancel(key),
				},
				close: () => operations.close(),
			};
		},
	};
}
