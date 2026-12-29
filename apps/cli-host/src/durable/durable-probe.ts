import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { RuntimeHost } from "@pi-square/runtime-core";
import { createDurableProcesses } from "@pi-square/runtime-node/durable";
import { answer, input, probeScope, receipt } from "./scope.js";

export async function run(entry: string) {
	if (process.argv.length !== 2 || process.send) throw new Error("Offline probe takes no arguments or IPC");
	const id = randomUUID().replaceAll("-", "");
	const scope = probeScope(id);
	const processes = createDurableProcesses({
		scope,
		host: { entry: new URL("durable-host.mjs", entry), args: () => [id] },
		worker: { entry: new URL("durable-worker.mjs", entry), args: () => [id] },
	});
	const runtime = new RuntimeHost({ sessionBackend: processes.backend });
	const config = { sessionId: scope.family, cwd: scope.cwd, executionMode: "sandbox" as const };
	const errors: unknown[] = [];
	let messages = 0;
	await mkdir(scope.cwd, { mode: 0o700 });
	try {
		await writeFile(join(scope.cwd, "owner"), String(process.pid), { flag: "wx", mode: 0o600 });
		await processes.start();
		const session = await runtime.createConversation(config);
		const sessionPath = session.sessionPath;
		if (!sessionPath || (await session.prompt(input))?.status !== "completed") throw new Error("Offline turn failed");
		const history = session.readHistory().filter((item) => item.type === "message");
		messages = history.length;
		const text = history.at(-1)?.message;
		const tool = history.at(-2)?.message;
		if (
			messages !== 4 ||
			history[0].message.role !== "user" ||
			!JSON.stringify(history[0].message.content).includes(input.text) ||
			history[0].messageId !== input.messageId ||
			tool?.role !== "toolResult" ||
			tool.toolCallId !== "probe-call" ||
			tool.isError ||
			tool.content[0]?.type !== "text" ||
			tool.content[0].text !== receipt ||
			text?.role !== "assistant" ||
			text.content[0]?.type !== "text" ||
			text.content[0].text !== answer
		) {
			throw new Error("Unexpected committed probe history");
		}
		await runtime.disposeSession(scope.family);
		await processes.restart("worker");
		async function verifyReopened() {
			const reopened = await runtime.createConversation({ ...config, sessionPath });
			if (
				reopened.sessionPath !== sessionPath ||
				!isDeepStrictEqual(
					reopened.readHistory().filter((item) => item.type === "message"),
					history,
				)
			) {
				throw new Error("Different history after Worker restart");
			}
		}
		await verifyReopened();
		// 第二代持有真实写锁时异常退出；确认退出后再请求重开，不能把 IPC 断开当作交锁依据。
		const lost = processes.current("worker");
		if (!lost) throw new Error("Missing reopened Worker");
		if (!lost.child.kill("SIGKILL")) throw new Error("Could not stop probe Worker");
		await once(lost.child, "exit", { signal: AbortSignal.timeout(15_000) });
		await runtime.disposeSession(scope.family);
		await processes.restart("worker");
		await verifyReopened();
	} catch (error) {
		errors.push(error);
	} finally {
		for (const cleanup of [
			() => runtime.close(),
			() => processes.close(),
			() => rm(scope.cwd, { recursive: true, force: true }),
		]) {
			try {
				await cleanup();
			} catch (error) {
				errors.push(error);
			}
		}
	}
	if (errors.length) throw new AggregateError(errors, "Durable artifact probe failed");
	console.log(JSON.stringify({ status: "reopened", messages, operation: "verified" }));
}
