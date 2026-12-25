import { join } from "node:path";
import { Worker } from "node:worker_threads";

type Source = {
	directory: string;
	binding: { cwd: string; agentId: string; revision: string };
	families: string[];
	projectSubject?: string;
	projectForks?: true;
	codingDigest?: string;
};
export function managedDirectoryReader(entries: string, signal: AbortSignal) {
	let readers = 0;
	let drained = Promise.resolve();
	function finished() {
		readers--;
	}
	// 目录扫描也会逐族取零等待排他锁，因此不能仅按族串行。在途和待启动共用原四项上限。
	async function read<T>(request: object, source: () => Source): Promise<T> {
		if (signal.aborted || readers >= 4) throw new Error("Desktop directory unavailable");
		readers++;
		const result = drained.then(() => {
			if (signal.aborted) throw new Error("Desktop directory unavailable");
			const worker = new Worker(join(entries, "durable-directory.mjs"), {
				execArgv: [],
				env: { SystemRoot: process.env.SystemRoot },
				workerData: { ...source(), request },
			});
			return new Promise<T>((resolve, reject) => {
				let reply: T | undefined;
				let failed = false;
				worker.once("message", (value: T) => {
					reply = value;
				});
				worker.once("error", () => {
					failed = true;
				});
				worker.once("exit", (code) => {
					if (signal.aborted || failed || code !== 0 || reply === undefined)
						reject(new Error("Desktop directory read failed"));
					else resolve(reply);
				});
			});
		});
		// 后继只等待清理完成；本次失败仍由原调用者接收，不影响下一次独立查询。
		drained = result.then(finished, finished);
		return result;
	}
	return { read, drain: () => drained };
}
