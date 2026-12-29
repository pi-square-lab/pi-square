import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Worker } from "node:worker_threads";
import { checkHistoryTail, createHistoryPager, type DurableHistoryWindowResult } from "@pi-square/runtime-node/durable";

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
	async function schedule<T>(operation: () => Promise<T>): Promise<T> {
		if (signal.aborted || readers >= 4) throw new Error("Desktop directory unavailable");
		readers++;
		const result = drained.then(() => {
			if (signal.aborted) throw new Error("Desktop directory unavailable");
			return operation();
		});
		// 后继只等待清理完成；本次失败仍由原调用者接收，不影响下一次独立查询。
		drained = result.then(finished, finished);
		return result;
	}
	function dispatch<T>(request: object, source: Source) {
		const worker = new Worker(join(entries, "durable-directory.mjs"), {
			execArgv: [],
			env: { SystemRoot: process.env.SystemRoot },
			workerData: { ...source, request },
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
	}
	function read<T>(request: object, source: () => Source) {
		return schedule(() => dispatch<T>(request, source()));
	}
	// 只读批量和知识记录没有活动写者。每个授权实例单独签发游标，修订来自原计划或材料索引。
	function recordPages(source: (path: string) => Promise<() => Source>) {
		const page = createHistoryPager();
		return async (path: string, id: string, { limit, before }: { limit: number; before?: string }) => {
			checkHistoryTail(limit);
			return schedule(async () => {
				const bound = (await source(path))();
				if (!bound.families.includes(id)) throw new Error("Unverified record identity");
				const result = await page(
					{ id, path, familyId: id, familyPath: path },
					0,
					bound.binding.revision,
					limit,
					before,
					(window) => dispatch<DurableHistoryWindowResult>({ kind: "window", id, path, window }, bound),
				);
				// 未中止的授权也可能在读取期间换计划、重写索引或改绑任务路径。
				if (!isDeepStrictEqual((await source(path))(), bound)) throw new Error("Retired record binding");
				return result;
			});
		};
	}
	return { read, recordPages, drain: () => drained };
}
