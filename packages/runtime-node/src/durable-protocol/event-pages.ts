import { createHash } from "node:crypto";
import { type DurableRole, type Frame, maxBytes, modelContextPage } from "./contract.js";
import { type DurableTransport, decodeEnvelope, decodeWire, encode } from "./transport.js";

// 只有已握手的两条输出方向可以分片，不给任意命令、操作和回执放宽上限。
function allowed(frame: Frame, from: DurableRole, to: DurableRole) {
	return (
		(from === "worker" && to === "control" && frame.type === "event") ||
		(from === "host" && to === "worker" && frame.type === "request" && frame.method === "model.event")
	);
}

function digest(bytes: Buffer) {
	return createHash("sha256").update(bytes).digest("hex");
}

// 同一方向按顺序同步写完一个逻辑事件。窗口、ACK、截止和去重按原事件计，不为分片建立新订阅。
export function sendFrame(transport: DurableTransport, frame: Frame, from: DurableRole, to: DurableRole) {
	if (!allowed(frame, from, to)) return transport.send(encode(frame));
	const wire = encode(frame, true);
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

/** 每条有序连接至多一个未完成事件，乱序、穿插和超时必须关闭连接，不能跳过提交。 */
export class EventPages {
	private pending?: { bytes: Buffer; digest: string; offset: number; timer: NodeJS.Timeout };

	constructor(
		private readonly from: DurableRole,
		private readonly to: DurableRole,
		private readonly expire: () => void,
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
			!((this.from === "host" && this.to === "worker") || (this.from === "worker" && this.to === "control"))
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
			if (!allowed(result, this.from, this.to)) throw new Error("Invalid paged event");
			return result;
		} finally {
			this.clear();
		}
	}
}
