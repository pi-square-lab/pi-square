import type { ChildProcess } from "node:child_process";
import { createDurableIpc, type DurableTransport } from "../durable-protocol/index.js";

// 控制帧使用 S4 原字符串；受管能力帧只能在父端已配对的两条 fork 上中继。
export function channel(endpoint: ChildProcess | NodeJS.Process) {
	const ipc = createDurableIpc(endpoint);
	let relay: ((data: string) => void) | undefined;
	let retire: (() => void) | undefined;
	let receive: ((data: unknown) => void) | undefined;
	let fail: (() => void) | undefined;
	function stop() {
		fail?.();
		retire?.();
		ipc.close();
	}
	const off = ipc.listen((data) => {
		if (typeof data !== "string" || Buffer.byteLength(data) > 128 * 1024 + 1) return stop();
		if (data.startsWith("@")) relay?.(data.slice(1));
		else if (receive) receive(data);
		else stop();
	}, stop);
	const control: DurableTransport = {
		send: ipc.send,
		listen(listener, disconnect) {
			receive = listener;
			fail = disconnect;
			return () => {
				receive = undefined;
				fail = undefined;
				off();
			};
		},
		close: ipc.close,
	};
	const capabilities: DurableTransport = {
		send(data) {
			ipc.send(`@${data}`);
		},
		listen(listener, disconnect) {
			if (relay) throw new Error("Capability channel occupied");
			relay = listener;
			retire = disconnect;
			return () => {
				if (listener === relay) {
					relay = undefined;
					retire = undefined;
				}
			};
		},
		close() {
			relay = undefined;
			retire = undefined;
		},
	};
	return { control, capabilities };
}
