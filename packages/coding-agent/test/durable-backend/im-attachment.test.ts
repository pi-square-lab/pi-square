import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createNodeFileInspectionOperations } from "@pi-square/runtime-node/coding";
import { createOperationHost, type OperationResult, operationDigest } from "@pi-square/runtime-node/durable";
import { expect, it, onTestFinished } from "vitest";
import { createImSendAttachmentTool } from "../../src/features/im-send-attachment/index.js";
import { runRpcModeWithCapabilities } from "../../src/rpc/rpc-mode.js";
import type { ImHostBridge } from "../../src/rpc/rpc-session-capabilities.js";

// 隔离装配：只让原工具发送夹具文件，不能由提示词提供路径。平台边界由本地帧替身接收。
it.each(["confirmed", "denied", "lost"] as const)("IM 附件 %s：断开后按原操作查询和重提，不再发送", async (mode) => {
	const directory = await mkdtemp(join(import.meta.dirname, ".operation-"));
	onTestFinished(() => rm(directory, { recursive: true, force: true }));
	const path = join(directory, "attachment.txt");
	await writeFile(path, "local fixture");
	const input = { description: "Send attachment", path, kind: "file" as const };
	const key = {
		taskId: "task",
		callId: "call",
		operationId: "operation",
		target: "fixture:chat:file-v1",
		digest: operationDigest(input),
	};
	const frames: unknown[] = [];
	const receipts: OperationResult[] = [];
	for (const epoch of [1, 2]) {
		let sender!: ImHostBridge;
		let close!: () => void;
		let receive!: (line: string) => void;
		const operations = createOperationHost({
			directory,
			provision: epoch === 1,
			subject: "fixture",
			family: "family",
			epoch,
			currentEpoch: () => epoch,
			authorize: (ref) => ref.target === key.target && ref.digest === key.digest,
			approve: async () => mode !== "denied",
			async execute(ref, _params, signal) {
				const tool = createImSendAttachmentTool({ sender, fileOperations: createNodeFileInspectionOperations() });
				const result = await tool.execute({
					sessionId: "family",
					turnId: "turn",
					toolCallId: ref.callId,
					input,
					signal,
				});
				const { details } = result;
				if (
					details &&
					typeof details === "object" &&
					"messageId" in details &&
					typeof details.messageId === "string"
				)
					return details.messageId;
				return { status: "unknown" };
			},
		});
		try {
			const exitCode = await new Promise<number>((exit, reject) => {
				void runRpcModeWithCapabilities(
					{
						profile: { id: "greenfield-im", hostBridge: "required", commands: ["prompt"] },
						async initialize(init) {
							if (!init.hostBridge) throw new Error("Missing host bridge");
							sender = init.hostBridge;
						},
						subscribe: () => () => {},
						async shutdown() {},
						async dispose() {},
						turn: {
							async prompt() {
								try {
									if (epoch === 2) receipts.push(await operations.get(key));
									receipts.push(await operations.start(key, input));
								} catch (error) {
									reject(error);
								} finally {
									if (mode !== "lost" || epoch === 2) close();
								}
							},
							async abort() {},
							async steer() {},
							async followUp() {},
						},
					},
					{
						exit,
						enableHostBridge: true,
						createRequestId: () => `request-${epoch}`,
						transport: {
							start(line, end) {
								receive = line;
								close = end;
								line(JSON.stringify({ type: "prompt", message: "send", id: "prompt" }));
							},
							write(frame) {
								if (!frame || typeof frame !== "object" || !("type" in frame) || frame.type !== "host_request")
									return;
								frames.push(JSON.parse(JSON.stringify(frame)));
								queueMicrotask(() => {
									if (mode === "lost") close();
									else
										receive(
											JSON.stringify({
												type: "host_response",
												id: `request-${epoch}`,
												success: true,
												data: { messageId: "sent-1" },
											}),
										);
								});
							},
							close: () => close(),
						},
					},
				).catch(reject);
			});
			expect(exitCode).toBe(0);
			await expect(sender.sendAttachment({ path, kind: "file" })).rejects.toThrow("RPC host bridge closed");
		} finally {
			operations.close();
		}
	}
	const expected = {
		operationId: key.operationId,
		...(mode === "confirmed"
			? { status: "succeeded", output: "sent-1" }
			: { status: mode === "denied" ? "failed" : "unknown" }),
	};
	expect(receipts).toEqual([expected, expected, expected]);
	expect(frames).toEqual(
		mode === "denied"
			? []
			: [{ type: "host_request", method: "send_attachment", id: "request-1", params: { path, kind: "file" } }],
	);
});
