import { createHash } from "node:crypto";
import {
	type DurableRole,
	type Frame,
	maxBytes,
	maxEventBytes,
	maxPromptBytes,
	modelContextPage,
	type RequestFrame,
} from "./contract.js";
import { type DurableTransport, decodeEnvelope, decodeWire, encode } from "./transport.js";

function commandKind(frame: RequestFrame) {
	const { params } = frame;
	return frame.method === "session.command" && params && typeof params === "object" && !Array.isArray(params)
		? params.kind
		: undefined;
}

export function queueReply(frame: RequestFrame) {
	const kind = commandKind(frame);
	if (kind === "history") {
		// 编辑回填的原文与此前入队的长消息同源；其他历史操作仍只允许单帧回执。
		const { input } = frame.params as { input: unknown };
		return !!input && typeof input === "object" && "action" in input && input.action === "navigateForEdit";
	}
	return kind === "recall" || kind === "clear";
}

// 按原方法和方向限制完整信封；分片本身没有方法或执行权。
export function frameLimit(frame: Frame, from: DurableRole, to: DurableRole, queue = false) {
	if (
		from === "control" &&
		to === "worker" &&
		frame.type === "request" &&
		(commandKind(frame) === "prompt" || frame.method === "session.summarize")
	)
		return maxPromptBytes;
	if (from === "worker" && to === "control" && (frame.type === "event" || (queue && frame.type === "response")))
		return maxEventBytes;
	if (from === "host" && to === "worker" && frame.type === "request" && frame.method === "model.event")
		return maxEventBytes;
	return maxBytes;
}

function digest(bytes: Buffer) {
	return createHash("sha256").update(bytes).digest("hex");
}

// 同一方向同步写完一个逻辑信封。请求身份、截止、窗口与 ACK 不按片计。
export function sendFrame(
	transport: DurableTransport,
	frame: Frame,
	from: DurableRole,
	to: DurableRole,
	queue = false,
) {
	const limit = frameLimit(frame, from, to, queue);
	const wire = encode(frame, limit);
	const total = Buffer.byteLength(wire);
	if (total <= maxBytes) return transport.send(wire);
	const bytes = Buffer.from(wire);
	try {
		const { version, epoch, family } = frame;
		const header = { version, epoch, family, type: "event.part", total, digest: digest(bytes) };
		for (let offset = 0; offset < total; offset += modelContextPage) {
			const data = bytes.toString("base64", offset, offset + modelContextPage);
			transport.send(encode({ ...header, offset, data }));
		}
	} finally {
		bytes.fill(0);
	}
}

/** 每条有序连接至多一个未完成信封，乱序、穿插和超时必须关闭连接。 */
export class EventPages {
	private pending?: { bytes: Buffer; digest: string; offset: number; timer: NodeJS.Timeout };

	constructor(
		private readonly from: DurableRole,
		private readonly to: DurableRole,
		private readonly expire: () => void,
		private readonly acceptsQueueReply: (frame: Extract<Frame, { type: "response" }>) => boolean,
	) {}

	clear() {
		if (!this.pending) return;
		clearTimeout(this.pending.timer);
		this.pending.bytes.fill(0);
		this.pending = undefined;
	}

	read(data: unknown, family: string, epoch: number, ready: boolean): Frame | undefined {
		const frame = decodeWire(data);
		if (frame.type !== "event.part") {
			if (this.pending) throw new Error("Interrupted event");
			return frame;
		}
		if (
			!ready ||
			frame.family !== family ||
			frame.epoch !== epoch ||
			!(
				(this.from === "host" && this.to === "worker") ||
				(this.from === "worker" && this.to === "control") ||
				(this.from === "control" && this.to === "worker" && frame.total <= maxPromptBytes)
			)
		)
			throw new Error("Unexpected event page");
		const { offset, total } = frame;
		const page = Buffer.from(frame.data, "base64");
		if (
			page.length !== Math.min(modelContextPage, total - offset) ||
			page.toString("base64") !== frame.data ||
			(!this.pending && offset !== 0)
		)
			throw new Error("Invalid event page");
		this.pending ??= {
			bytes: Buffer.alloc(total),
			digest: frame.digest,
			offset: 0,
			timer: setTimeout(this.expire, 15000).unref(),
		};
		const current = this.pending;
		if (current.offset !== offset || current.bytes.length !== total || current.digest !== frame.digest)
			throw new Error("Mismatched event page");
		page.copy(current.bytes, offset);
		current.offset += page.length;
		if (current.offset !== total) return;
		try {
			if (digest(current.bytes) !== current.digest) throw new Error("Corrupt event");
			const result = decodeEnvelope(new TextDecoder("utf-8", { fatal: true }).decode(current.bytes));
			const queue = result.type === "response" && this.acceptsQueueReply(result);
			if (total > frameLimit(result, this.from, this.to, queue)) throw new Error("Invalid paged envelope");
			return result;
		} finally {
			this.clear();
		}
	}
}
