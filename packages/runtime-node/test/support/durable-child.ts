import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const childEntry = new URL(import.meta.url);
export const scope = { family: "family", subject: "subject" };
export const groupScope = { ...scope, agentId: "agent", revision: "v1", cwd: "fixture" };

export function bootstrapSample(epoch: number) {
	return Uint8Array.from({ length: 64 * 1024 }, (_, index) => (epoch + index) % 256);
}

if (import.meta.main) {
	// 真实 fork 不继承父进程 loader；只在测试入口显式启用源码解析。
	const { register } = await import("tsx/esm/api");
	const unregister = register();
	const { createDurableIpc, createDurablePeer } = await import("../../src/durable-protocol/index.js");
	const { createDurableSupervisor, guardDurableParent, readDurableHostInput, readDurableWorkerInput } = await import(
		"../../src/durable-supervisor/index.js"
	);
	const [mode, directory] = process.argv.slice(2);
	const role = process.env.PI_SQUARE_DURABLE_ROLE;
	const serving = ["bootstrap", "bootstrap-both", "bootstrap-worker-only"].includes(mode)
		? await import("../../src/durable-session/children.js")
		: undefined;
	await unregister();
	if (serving) {
		const { serveDurableHost, serveDurableWorker } = serving;
		const host = role === "host";
		if (mode === "bootstrap-both" || (host ? mode === "bootstrap" : mode === "bootstrap-worker-only")) {
			const [consume, wrong] = host
				? [readDurableHostInput, readDurableWorkerInput]
				: [readDurableWorkerInput, readDurableHostInput];
			const rejected = async (read: () => Promise<Uint8Array>) =>
				read().then(
					() => false,
					() => true,
				);
			if (!(await rejected(wrong))) process.exit(73);
			const bytes = await consume();
			const expected = bootstrapSample(Number(process.env.PI_SQUARE_DURABLE_EPOCH) + (host ? 0 : 128));
			if (bytes.length !== expected.length || bytes.some((byte, i) => byte !== expected[i])) process.exit(71);
			bytes.fill(0);
			if (!(await rejected(consume))) process.exit(72);
		}
		if (host) {
			serveDurableHost(groupScope, {
				attach() {
					throw new Error("Unexpected session");
				},
				async dispose() {},
			});
		} else {
			serveDurableWorker(groupScope, {
				createBackend() {
					throw new Error("Unexpected session");
				},
			});
		}
	} else if (mode === "read-input") {
		const status = await readDurableHostInput().then(
			(data) => data.length,
			() => 0,
		);
		if (!process.send) process.exit(status ? 75 : 74);
		process.send(status);
	} else if (mode === "closed-input") {
		guardDurableParent();
		// Windows 写端可能先报告内核已接收，不能因此假冒消费成功的握手。
		process.once("message", () => process.exit(73));
		process.stdin.once("close", () => writeFileSync(join(directory, "closed"), String(process.pid)));
		process.stdin.destroy();
		setInterval(() => process.exit(99), 60_000);
	} else if (mode === "parent") {
		const entry = { entry: childEntry, args: () => ["guarded", directory] };
		const controller = createDurableSupervisor({
			host: entry,
			worker: entry,
			connect: ({ role: peer, child, epoch, signal }) =>
				createDurablePeer({
					...scope,
					role: "control",
					peer,
					epoch,
					signal,
					transport: createDurableIpc(child),
				}).connect(),
			async drain() {
				throw new Error("Unexpected graceful shutdown");
			},
		});
		await controller.start();
		process.send?.([controller.current("worker")?.child.pid, controller.current("host")?.child.pid]);
	} else if (role === "worker" || role === "host") {
		const epoch = Number(process.env.PI_SQUARE_DURABLE_EPOCH);
		if (
			process.env.PI_SQUARE_TEST_PRIVATE ||
			process.execArgv.length !== 1 ||
			process.execArgv[0] !== "--max-semi-space-size=8" ||
			process.env.NODE_OPTIONS
		) {
			throw new Error("Unexpected parent state");
		}
		if (mode === "consume-input") (await readDurableHostInput()).fill(0);
		let lock: DatabaseSync | undefined;
		guardDurableParent(async () => {
			lock?.close();
			if (mode === "guarded") writeFileSync(join(directory, role), String(process.pid));
			if (mode === "stuck") await new Promise<never>(() => undefined);
		});
		if (mode === "writer" || (mode === "guarded" && role === "worker")) {
			lock = new DatabaseSync(join(directory, "lease.sqlite"));
			lock.exec("BEGIN IMMEDIATE");
		}
		if (mode === "guarded") setInterval(() => process.exit(99), 60_000);
		if (mode !== "silent") {
			const transport = createDurableIpc(process);
			if (mode === "old-version") {
				const send = transport.send;
				transport.send = (frame) => send(frame.replace('"version":1', '"version":0'));
			}
			createDurablePeer({
				...scope,
				role,
				peer: "control",
				epoch: mode === "incompatible" ? epoch + 1 : epoch,
				transport,
				handlers: {
					open: ({ sessionId }) => ({ sessionId, position: epoch }),
					drain: () => (mode === "blocked" ? new Promise<never>(() => undefined) : { accepted: true }),
				},
			});
		}
	} else {
		throw new Error("Invalid durable role");
	}
}
