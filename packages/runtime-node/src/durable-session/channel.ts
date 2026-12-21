import type { ChildProcess } from "node:child_process";
import { createDurableIpc, type DurableTransport } from "../durable-protocol/index.js";

// 0 是进程监督口。其余槽由控制端单调分配，只有已绑定的两端可收发；不从帧中创建槽。
export function channel(endpoint: ChildProcess | NodeJS.Process) {
	const ipc = createDurableIpc(endpoint);
	const listeners = new Map<string, { receive(data: unknown): void; disconnect(): void }>();
	let closed = false;
	function stop() {
		if (closed) return;
		closed = true;
		off();
		const pending = [...listeners.values()];
		listeners.clear();
		for (const item of pending) item.disconnect();
		ipc.close();
	}
	const off = ipc.listen((data) => {
		if (typeof data !== "string" || Buffer.byteLength(data) > 128 * 1024 + 18) return stop();
		const sep = data.indexOf(":");
		if (sep < 1 || sep > 17) return stop();
		const key = data.slice(0, sep);
		if (!/^(0|@?[1-9]\d{0,15})$/.test(key)) return stop();
		const entry = listeners.get(key);
		if (!entry) return;
		const payload = data.slice(sep + 1);
		if (payload) entry.receive(payload);
		else entry.disconnect();
	}, stop);
	function lane(key: string): DurableTransport {
		let retired = false;
		return {
			send(data) {
				if (closed || retired) throw new Error("Retired durable channel");
				ipc.send(`${key}:${data}`);
			},
			listen(receive, disconnect) {
				if (closed || retired || listeners.has(key)) throw new Error("Durable channel unavailable");
				const item = { receive, disconnect };
				listeners.set(key, item);
				return () => {
					if (listeners.get(key) === item) listeners.delete(key);
				};
			},
			close() {
				if (retired || closed) return;
				retired = true;
				listeners.delete(key);
				if (key === "0") return stop();
				try {
					ipc.send(`${key}:`);
				} catch {
					stop();
				}
			},
		};
	}
	return {
		control: lane("0"),
		session: (lease: number) => ({ control: lane(String(lease)), capabilities: lane(`@${lease}`) }),
	};
}
