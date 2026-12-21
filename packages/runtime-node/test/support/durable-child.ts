import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const childEntry = new URL(import.meta.url);
export const scope = { family: "family", subject: "subject" };

if (import.meta.main) {
	// 真实 fork 不继承父进程 loader；只在测试入口显式启用源码解析。
	const { register } = await import("tsx/esm/api");
	const unregister = register();
	const { createDurableIpc, createDurablePeer } = await import("../../src/durable-protocol/index.js");
	const { createDurableSupervisor, guardDurableParent } = await import("../../src/durable-supervisor/index.js");
	await unregister();
	const [mode, directory] = process.argv.slice(2);
	const role = process.env.TENGEN_DURABLE_ROLE;
	if (mode === "parent") {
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
		const epoch = Number(process.env.TENGEN_DURABLE_EPOCH);
		if (process.env.TENGEN_TEST_PRIVATE || process.execArgv.length || process.env.NODE_OPTIONS) {
			throw new Error("Unexpected parent state");
		}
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
