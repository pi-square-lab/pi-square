import { Socket } from "node:net";
import type { Writable } from "node:stream";
import { finished } from "node:stream/promises";
import { isUint8Array } from "node:util/types";
import type { DurableChildRole, DurableSupervisorOptions } from "./types.js";

const maxInput = 64 * 1024;
const failures = { host: "Durable Host input failed", worker: "Durable Worker input failed" };

export function createChildInputWriter() {
	// 同一 Buffer 池中不重叠的分配是独立输入；同一片内存即使换视图也不能再用于下一代。
	const issued = new WeakMap<ArrayBufferLike, { start: number; end: number }[]>();
	return async (
		role: DurableChildRole,
		provide: NonNullable<DurableSupervisorOptions["hostInput"]>,
		pipe: Writable | null,
		epoch: number,
		signal: AbortSignal,
	) => {
		const failure = failures[role];
		if (!pipe) throw new Error(failure);
		// 在取数前监听错误；写入回调之后仍可能单独触发 error（如 EPIPE）。
		const flushed = finished(pipe, { readable: false });
		async function send(destination: Writable) {
			const bytes = await provide(epoch, signal);
			if (!isUint8Array(bytes)) throw new Error(failure);
			try {
				signal.throwIfAborted();
				if (!bytes.byteLength || bytes.byteLength > maxInput) throw new Error(failure);
				const start = bytes.byteOffset;
				const end = start + bytes.byteLength;
				const ranges = issued.get(bytes.buffer) ?? [];
				if (ranges.some((r) => start < r.end && end > r.start)) throw new Error(failure);
				ranges.push({ start, end });
				issued.set(bytes.buffer, ranges);
				destination.end(bytes);
				await flushed;
			} finally {
				bytes.fill(0);
			}
		}
		try {
			await Promise.all([flushed, send(pipe)]);
		} catch {
			// 取数方及底层流的异常都可能带入敏感内容，不能沿 cause 传播。
			throw new Error(failure);
		} finally {
			pipe.destroy();
		}
	};
}

let claimed = false;

/** 仅供独立 Host 在开始握手前调用一次。调用者在解析后负责清零返回值。 */
export function readDurableHostInput() {
	return readInput("host");
}

/** 仅供独立 Worker 在开始握手前调用一次；与 Host 输入互斥。 */
export function readDurableWorkerInput() {
	return readInput("worker");
}

async function readInput(role: DurableChildRole): Promise<Uint8Array> {
	const failure = failures[role];
	const epoch = Number(process.env.PI_SQUARE_DURABLE_EPOCH);
	if (
		claimed ||
		!process.send ||
		!process.connected ||
		process.env.PI_SQUARE_DURABLE_ROLE !== role ||
		!Number.isSafeInteger(epoch) ||
		epoch <= 0 ||
		process.stdin.isTTY ||
		!(process.stdin instanceof Socket)
	)
		throw new Error(failure);
	claimed = true;
	const input = process.stdin;
	const disconnect = () => input.destroy();
	process.once("disconnect", disconnect);
	const buffer = new Uint8Array(maxInput);
	let length = 0;
	try {
		for await (const chunk of input) {
			if (!isUint8Array(chunk)) throw new Error(failure);
			try {
				if (length + chunk.byteLength > maxInput) throw new Error(failure);
				buffer.set(chunk, length);
				length += chunk.byteLength;
			} finally {
				chunk.fill(0);
			}
		}
		if (!length || !process.connected) throw new Error(failure);
		return buffer.slice(0, length);
	} catch {
		throw new Error(failure);
	} finally {
		buffer.fill(0);
		process.off("disconnect", disconnect);
		input.destroy();
	}
}
