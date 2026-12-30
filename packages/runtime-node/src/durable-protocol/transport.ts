import type { ChildProcess } from "node:child_process";
import { Value } from "@sinclair/typebox/value";
import { type DurableJson, envelope, type Frame, maxBytes, partSchema } from "./contract.js";

export interface DurableTransport {
	send(data: string): void;
	listen(receive: (data: unknown) => void, disconnect: () => void): () => void;
	close(): void;
}

// 禁止 JSON.stringify 悄悄删字段、执行 toJSON、把非有限数编码成 null 或丢失二进制类型。
export function isJson(value: unknown, depth = 0): value is DurableJson {
	if (depth > 32) return false;
	if (value === null || typeof value === "string" || typeof value === "boolean") return true;
	if (typeof value !== "object") return typeof value === "number" && Number.isFinite(value);
	if (Array.isArray(value)) {
		if (Object.getPrototypeOf(value) !== Array.prototype || Reflect.ownKeys(value).length !== value.length + 1)
			return false;
		for (let i = 0; i < value.length; i++) {
			const field = Object.getOwnPropertyDescriptor(value, i);
			if (!field || !("value" in field) || !isJson(field.value, depth + 1)) return false;
		}
		return true;
	}
	if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return false;
	return Reflect.ownKeys(value).every((key) => {
		const field = Object.getOwnPropertyDescriptor(value, key);
		return (
			typeof key === "string" &&
			key !== "__proto__" &&
			field?.enumerable &&
			"value" in field &&
			isJson(field.value, depth + 1)
		);
	});
}

export function encode(value: unknown, limit = maxBytes): string {
	if (!isJson(value)) throw new Error("Invalid protocol data");
	const wire = JSON.stringify(value);
	if (Buffer.byteLength(wire) > limit) throw new Error("Frame too large");
	return wire;
}

// 无 reviver 的 JSON.parse 不会产生访问器、原型实例、稀疏数组或符号键。
// 仍需拒绝超深结构、原型键和溢出到 Infinity 的合法数字文本。
function validParsed(value: DurableJson, depth: number): boolean {
	if (depth > 32) return false;
	if (value === null || typeof value !== "object") return typeof value !== "number" || Number.isFinite(value);
	if (Array.isArray(value)) {
		for (const item of value) if (!validParsed(item, depth + 1)) return false;
	} else {
		for (const key of Object.keys(value)) {
			if (key === "__proto__" || !validParsed(value[key], depth + 1)) return false;
		}
	}
	return true;
}

export function parseDurableJson(data: string, depth = 0): DurableJson {
	const value: DurableJson = JSON.parse(data);
	if (!validParsed(value, depth)) throw new Error("Invalid protocol data");
	return value;
}

export function decodeEnvelope(data: string): Frame {
	const frame: unknown = parseDurableJson(data);
	if (!Value.Check(envelope, frame)) throw new Error("Invalid envelope");
	return frame;
}

export function decodeWire(data: unknown) {
	if (typeof data !== "string" || Buffer.byteLength(data) > maxBytes) throw new Error("Invalid frame");
	const frame: unknown = parseDurableJson(data);
	if (!(Value.Check(envelope, frame) || Value.Check(partSchema, frame))) throw new Error("Invalid envelope");
	return frame;
}

export function createDurableLoopback(): [DurableTransport, DurableTransport] {
	const channels = [new AbortController(), new AbortController()];
	const receivers = new Map<number, (wire: string) => void>();
	function endpoint(index: number): DurableTransport {
		return {
			send(data) {
				if (channels[index].signal.aborted || !receivers.has(1 - index)) throw new Error("Peer disconnected");
				queueMicrotask(() => receivers.get(1 - index)?.(data));
			},
			listen(receive, disconnect) {
				if (channels[index].signal.aborted || receivers.has(index)) throw new Error("Channel unavailable");
				receivers.set(index, receive);
				channels[index].signal.addEventListener("abort", disconnect, { once: true });
				return () => {
					channels[index].signal.removeEventListener("abort", disconnect);
					receivers.delete(index);
				};
			},
			close() {
				for (const channel of channels) channel.abort();
			},
		};
	}
	return [endpoint(0), endpoint(1)];
}

/** 调用者必须交付独占的 fork IPC；协议只接收字符串，不监听日志或共享调试端点。 */
export function createDurableIpc(channel: ChildProcess | NodeJS.Process): DurableTransport {
	let disconnected: (() => void) | undefined;
	return {
		send(data) {
			if (!channel.connected || !channel.send) throw new Error("IPC unavailable");
			const done = (error: Error | null) => {
				if (error) disconnected?.();
			};
			channel.send(data, undefined, {}, done);
		},
		listen(receive, disconnect) {
			if (!channel.connected || disconnected) throw new Error("IPC unavailable");
			disconnected = disconnect;
			channel.on("message", receive);
			channel.once("disconnect", disconnect);
			channel.once("error", disconnect);
			return () => {
				disconnected = undefined;
				channel.off("message", receive);
				channel.off("disconnect", disconnect);
				channel.off("error", disconnect);
			};
		},
		close() {
			if (channel.connected) channel.disconnect();
		},
	};
}
