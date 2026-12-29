import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { expect, it, onTestFinished } from "vitest";
import { getPiSquareHomePath, readStorageHomeId } from "../src/index.js";

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "registration-"));
	onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

it("两个独立宿主同时确认空目录后只发布一个用户身份", async () => {
	const root = fixture();
	const barrier = new SharedArrayBuffer(4);
	const source = new URL("../src/storage-ownership.ts", import.meta.url).href;
	// 两方均已读取空目录后才放行首次登记；不依赖宿主调度或随机重试。
	const register = () =>
		new Promise<string>((resolve, reject) => {
			const worker = new Worker(
				`
			const { workerData, parentPort } = require("node:worker_threads");
			const fs = require("node:fs");
			const { root, barrier, source } = workerData;
			const waiting = new Int32Array(barrier);
			const open = fs.opendirSync;
			fs.opendirSync = function (path, ...args) {
				const directory = open(path, ...args);
				if (path === root) {
					const read = directory.readSync.bind(directory);
					directory.readSync = () => {
						const entry = read();
						if (Atomics.add(waiting, 0, 1) === 0) {
							if (Atomics.wait(waiting, 0, 1, 5000) === "timed-out") throw Error("registration barrier");
						} else Atomics.notify(waiting, 0);
						return entry;
					};
				}
				return directory;
			};
			require("node:module").syncBuiltinESMExports();
			import(source).then(({ storageRoot }) => parentPort.postMessage(storageRoot(root, "home", "initialize").id));
		`,
				{ eval: true, execArgv: [], workerData: { root, barrier, source } },
			);
			let result: string | undefined;
			worker.once("message", (id: string) => {
				result = id;
			});
			worker.once("error", reject);
			worker.once("exit", (code) =>
				code === 0 && result ? resolve(result) : reject(new Error(`registration exit ${code}`)),
			);
		});
	const results = await Promise.allSettled([register(), register()]);
	const id = readStorageHomeId(root);
	expect(results).toEqual(Array(2).fill({ status: "fulfilled", value: id }));
	expect(readdirSync(root)).toEqual([".pi-square-owner.json"]);
}, 15000);

it.each(["", "{", '{"product":"tengen2"}'])("损坏或未完成的标记不能被重新登记：%j", (contents) => {
	const root = join(fixture(), "home");
	mkdirSync(root);
	const marker = join(root, ".pi-square-owner.json");
	writeFileSync(marker, contents);
	expect(() => getPiSquareHomePath({ env: { PI_SQUARE_HOME: root } })).toThrow(/Invalid pi-square/);
	expect(readFileSync(marker, "utf8")).toBe(contents);
});
