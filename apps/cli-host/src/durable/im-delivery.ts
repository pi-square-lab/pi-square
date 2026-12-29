import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { createImSendAttachmentToolRegistration, type ImHostBridge } from "@pi-square/coding-agent/rpc";
import { createNodeFileInspectionOperations } from "@pi-square/runtime-node/coding";
import {
	type DurableApproval,
	type DurableContext,
	type DurableHandlers,
	type OperationIdentity,
	operationDigest,
} from "@pi-square/runtime-node/durable";
import { z } from "zod";
import { projectOutput } from "./text-binding.js";

const selection = z.strictObject({
	name: projectOutput,
	recipient: z
		.string()
		.trim()
		.min(1)
		.max(256)
		.refine((s) => !/[\r\n\0]/.test(s)),
	bytes: z.instanceof(Uint8Array).refine((bytes) => bytes.length > 0 && bytes.length <= 65536),
	provision: z.boolean(),
});
export type ImAttachment = Readonly<z.infer<typeof selection>>;
function identity({ operationId, taskId, callId, target, digest }: OperationIdentity) {
	return operationDigest([operationId, taskId, callId, target, digest]);
}

/** 只有受信 IM 嵌入者持有原聊天的 RPC 管道与附件快照。握手不授予本机路径访问权。 */
export function imDelivery(input: ImAttachment, directory: string, family: string) {
	const selected = selection.parse(input);
	const bytes = Buffer.from(selected.bytes);
	const { name, recipient, provision } = selected;
	const sha256 = createHash("sha256").update(bytes).digest("hex");
	const preview = JSON.stringify({ recipient, name, size: bytes.length, sha256 });
	const target = `im:attachment:${operationDigest([family, preview])}`;
	const digest = operationDigest({});
	type Grant = { deadline: number; accepted: Promise<boolean> };
	type Owner = { connection: AbortSignal; bridge: ImHostBridge; grants: Map<string, Grant> };
	let owner: Owner | undefined;
	function bind(bridge: ImHostBridge, connection: AbortSignal) {
		if (owner || connection.aborted) throw new Error("IM bridge unavailable");
		const active: Owner = { connection, bridge, grants: new Map() };
		owner = active;
		const release = () => {
			if (owner === active) owner = undefined;
			active.grants.clear();
			connection.removeEventListener("abort", release);
		};
		connection.addEventListener("abort", release, { once: true });
		return release;
	}
	function current(ctx: DurableContext) {
		return owner &&
			ctx.family === family &&
			ctx.connection === owner.connection &&
			!owner.connection.aborted &&
			!ctx.signal.aborted
			? owner
			: undefined;
	}
	function authorize(item: DurableApproval, ctx: DurableContext, resolve: () => Promise<{ accepted: boolean }>) {
		const active = current(ctx);
		if (!active || item.target !== target || item.digest !== digest) return;
		for (const [key, grant] of active.grants) if (grant.deadline <= Date.now()) active.grants.delete(key);
		const token = identity(item);
		if (active.grants.size >= 64 || active.grants.has(token)) return;
		// Host 可能在批准确认帧到达前发起交付。两条消息都必须与原调用吻合。
		const reply = resolve();
		const accepted = reply.then(
			(result) => result.accepted,
			() => false,
		);
		active.grants.set(token, { deadline: item.deadline, accepted });
		return reply;
	}
	const handlers: DurableHandlers = {
		async "operation.deliver"(key, ctx) {
			const { operationId } = key;
			const active = current(ctx);
			const token = identity(key);
			const grant = active?.grants.get(token);
			if (
				!active ||
				!grant ||
				!active.grants.delete(token) ||
				!(await grant.accepted) ||
				current(ctx) !== active ||
				grant.deadline <= Date.now()
			)
				return { operationId, status: "failed" };
			const { deadline } = grant;
			let folder: string | undefined;
			let dispatched = false;
			try {
				// 原网关只接受本机文件路径。使用受信私有根独占创建副本，不按审批前的路径重读来源文件。
				if (realpathSync.native(directory) !== directory) return { operationId, status: "failed" };
				folder = mkdtempSync(join(directory, ".im-out-"));
				const path = join(folder, name);
				writeFileSync(path, bytes, { flag: "wx", mode: 0o600 });
				const { tool } = createImSendAttachmentToolRegistration({
					fileOperations: createNodeFileInspectionOperations(),
					sender: {
						sendAttachment(params) {
							if (
								current(ctx) !== active ||
								Date.now() >= deadline ||
								params.path !== path ||
								params.kind !== "file"
							)
								throw new Error("Retired IM delivery");
							dispatched = true;
							return active.bridge.sendAttachment(params);
						},
					},
				});
				const result = await tool.execute({
					sessionId: family,
					turnId: key.taskId,
					toolCallId: key.callId,
					signal: ctx.signal,
					input: { path, kind: "file", description: "Send the approved attachment" },
				});
				const details = result.details;
				if (
					!result.isError &&
					details &&
					typeof details === "object" &&
					"messageId" in details &&
					typeof details.messageId === "string" &&
					/^[^\x00-\x1f]{1,256}$/.test(details.messageId) &&
					details.messageId.trim()
				)
					return { operationId, status: "succeeded", output: details.messageId };
				return { operationId, status: "unknown" };
			} catch {
				// 反向 RPC 写出之后的断连、超时或平台拒绝均不能证明未送达。
				return { operationId, status: dispatched ? "unknown" : "failed" };
			} finally {
				if (folder)
					await rm(folder, { recursive: true, force: true, maxRetries: 3 }).catch(() =>
						console.warn("IM attachment cleanup failed"),
					);
			}
		},
	};
	return { target, provision, preview, bind, handlers, authorize };
}
