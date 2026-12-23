import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { operationDigest } from "../durable-operations/index.js";
import { createDurableLoopback, createDurablePeer } from "../durable-protocol/index.js";
import { createDurablePageOperationHost, waitForDurablePageOperation } from "./page-operation.js";

const scope = { epoch: 1, subject: "subject", family: "family" };
const key = { operationId: "op", taskId: "task", callId: "call", digest: operationDigest({}), target: "page" };

function latch() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

it("物理成功后，重提、查询和取消都要复核原页面；复核中关闭不交付正文", async () => {
	const directory = mkdtempSync(join(import.meta.dirname, ".operations-"));
	const [a, b] = createDurableLoopback();
	const starts: string[] = [];
	let output = "original";
	let pause = false;
	const checking = latch();
	const resume = latch();
	const control = createDurablePeer({
		...scope,
		role: "control",
		peer: "host",
		transport: a,
		handlers: {
			"operation.present"({ operationId }) {
				starts.push(operationId);
				return { operationId, status: "running" };
			},
			async "operation.inspect"({ operationId }) {
				if (pause) {
					checking.resolve();
					await resume.promise;
				}
				return { operationId, status: "succeeded", output };
			},
		},
	});
	const host = createDurablePeer({ ...scope, role: "host", peer: "control", transport: b });
	const ops = createDurablePageOperationHost(host, {
		...scope,
		directory,
		provision: true,
		currentEpoch: () => 1,
		authorize: () => true,
		approve: async () => true,
	});
	onTestFinished(() => {
		resume.resolve();
		ops.close();
		host.close();
		control.close();
		rmSync(directory, { recursive: true, force: true });
	});
	await host.connect();
	expect(await ops.start(key, {})).toEqual({ operationId: "op", status: "running" });
	expect(await ops.get(key)).toEqual({ operationId: "op", status: "succeeded", output });
	output = "replacement";
	const unknown = { operationId: "op", status: "unknown" };
	expect(await ops.start(key, {})).toEqual(unknown);
	expect(await ops.get(key)).toEqual(unknown);
	expect(await ops.cancel(key)).toEqual(unknown);
	expect(starts).toEqual(["op"]);
	output = "original";
	pause = true;
	const pending = ops.get(key);
	await checking.promise;
	ops.close();
	resume.resolve();
	expect(await pending).toEqual(unknown);
});

it("撤销等待时不必等静默查询回执，也不关闭同组通道", async () => {
	const [a, b] = createDurableLoopback();
	const checking = latch();
	const resume = latch();
	const host = createDurablePeer({
		...scope,
		role: "host",
		peer: "worker",
		transport: a,
		handlers: {
			async "operation.get"({ operationId }) {
				checking.resolve();
				await resume.promise;
				return { operationId, status: "unknown" };
			},
		},
	});
	const worker = createDurablePeer({ ...scope, role: "worker", peer: "host", transport: b });
	onTestFinished(() => {
		resume.resolve();
		worker.close();
		host.close();
	});
	await worker.connect();
	const abort = new AbortController();
	const waiting = waitForDurablePageOperation(worker, key, abort.signal);
	await checking.promise;
	abort.abort();
	expect(
		await Promise.race([waiting.then(() => "retired"), new Promise((r) => setImmediate(r, "still waiting"))]),
	).toBe("retired");
	resume.resolve();
	expect(await worker.request("operation.get", key)).toEqual({ operationId: "op", status: "unknown" });
});
