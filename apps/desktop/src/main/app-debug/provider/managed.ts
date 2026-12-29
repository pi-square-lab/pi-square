import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpath, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { RuntimeHost } from "@pi-square/runtime-core";
import { createDurableProcesses } from "@pi-square/runtime-node/durable";
import type { ApplicationCacheNamespace } from "../../cache/application-cache-service.js";
import { DebugError } from "../types.js";

export async function compileManagedEntries(
	directory: string,
	desktopRoot: string,
	signal: AbortSignal,
	entries: readonly ("text-host" | "text-worker" | "durable-directory" | "managed-worker" | "managed-host")[] = [
		"managed-worker",
		"managed-host",
	],
) {
	const cli = resolve(desktopRoot, "../cli-host");
	for (const name of entries) {
		signal.throwIfAborted();
		await promisify(execFile)(
			process.execPath,
			[join(cli, "scripts/compile-standalone.mjs"), "--entry", name, "--outfile", join(directory, `${name}.mjs`)],
			{
				cwd: cli,
				windowsHide: true,
				signal,
				env: {
					SystemRoot: process.env.SystemRoot,
					TEMP: directory,
					TMP: directory,
					TMPDIR: directory,
					ELECTRON_RUN_AS_NODE: "1",
				},
			},
		);
	}
}

export interface ManagedProbeOptions {
	cache: ApplicationCacheNamespace;
	modelKey: string;
	signal: AbortSignal;
	hostInput: () => Promise<Uint8Array>;
	entries?: string;
}

function failure(phase: string) {
	return new DebugError(`DEBUG_MANAGED_${phase}`, `Managed model verification failed: ${phase}`);
}

export async function runManagedProbe(options: ManagedProbeOptions) {
	const { signal, modelKey } = options;
	if (signal.aborted) throw failure("ABORTED");
	const directory = await options.cache.createTemporaryDirectory("durable-model");
	let phase = "START_FAILED";
	let stopped = true;
	try {
		const cwd = await realpath(directory);
		const family = randomUUID();
		const revision = randomUUID();
		const [provider, modelId] = modelKey.split("/");
		const scope = { cwd, family, revision, subject: "managed-text", agentId: "coding-agent" };
		const args = () => [cwd, family, revision, provider, modelId];
		await writeFile(join(cwd, "owner"), String(process.pid), { flag: "wx", mode: 0o600 });
		if (!options.entries) await compileManagedEntries(cwd, process.cwd(), signal);
		signal.throwIfAborted();
		const group = createDurableProcesses({
			scope,
			host: { entry: join(options.entries ?? cwd, "managed-host.mjs"), args },
			worker: { entry: join(options.entries ?? cwd, "managed-worker.mjs"), args },
			hostInput: async () => {
				signal.throwIfAborted();
				return options.hostInput();
			},
		});
		const runtime = new RuntimeHost({ sessionBackend: group.backend });
		const config = { cwd, sessionId: family, executionMode: "sandbox" as const };
		const input = { messageId: randomUUID(), text: "Reply with OK only." };
		let result: {
			status: string;
			sameTurn: boolean;
			modelKey: string;
			messages: number;
			deltas: number;
			usage: { input: number; output: number };
		};
		let terminated: Promise<void> | undefined;
		const revoke = () => {
			// 全程持有退出回执；即使普通排空被打断，也能独立确认两端是否退出。
			terminated = group.terminate();
			void terminated.catch(() => undefined);
		};
		signal.addEventListener("abort", revoke, { once: true });
		stopped = false;
		try {
			await group.start();
			signal.throwIfAborted();
			const session = await runtime.createConversation(config);
			const sessionPath = session.sessionPath;
			if (!sessionPath) throw failure(phase);
			phase = "TURN_FAILED";
			signal.throwIfAborted();
			let deltas = 0;
			let turnId: string;
			const off = session.subscribe((event) => {
				if (event.channel === "assistant" && event.type === "text_delta") deltas++;
			});
			try {
				const receipt = await session.prompt(input);
				if (receipt.status !== "completed" || !receipt.turnId) throw failure(phase);
				turnId = receipt.turnId;
			} finally {
				off();
			}
			const history = session.readHistory().filter((row) => row.type === "message");
			const answer = history[1]?.message;
			if (
				history.length !== 2 ||
				history[0].messageId !== input.messageId ||
				history[0].message.role !== "user" ||
				answer?.role !== "assistant" ||
				answer.stopReason !== "stop" ||
				answer.provider !== provider ||
				answer.model !== modelId ||
				!answer.content.some((part) => part.type === "text" && part.text.trim()) ||
				!deltas
			)
				throw failure(phase);
			phase = "RECOVERY_FAILED";
			const before = group.current("worker")?.epoch;
			await runtime.disposeSession(family);
			await group.restart("worker");
			signal.throwIfAborted();
			if (!before || group.current("worker")?.epoch !== before + 1) throw failure(phase);
			const reopened = await runtime.createConversation({ ...config, sessionPath });
			const sameHistory = () =>
				isDeepStrictEqual(
					reopened.readHistory().filter((row) => row.type === "message"),
					history,
				);
			if (reopened.sessionPath !== sessionPath || !sameHistory()) throw failure(phase);
			const replay = await reopened.prompt(input);
			if (replay.status !== "completed" || replay.turnId !== turnId || !sameHistory()) throw failure(phase);
			const { input: inputTokens, output } = answer.usage;
			result = {
				status: "reopened",
				sameTurn: true,
				modelKey,
				messages: history.length,
				deltas,
				usage: { input: inputTokens, output },
			};
		} finally {
			try {
				await runtime.close();
			} finally {
				try {
					await group.close().catch((error: unknown) => {
						if (!terminated) throw error;
						return terminated;
					});
					stopped = true;
				} finally {
					signal.removeEventListener("abort", revoke);
				}
			}
		}
		signal.throwIfAborted();
		return result;
	} catch {
		throw failure(!stopped ? "SHUTDOWN_UNCONFIRMED" : signal.aborted ? "ABORTED" : phase);
	} finally {
		// 无法确认交锁时保留本轮隔离目录，不删除可能仍被写入的库。
		if (stopped)
			await rm(directory, { recursive: true, force: true, maxRetries: 3 }).catch(() => {
				throw failure("CLEANUP_FAILED");
			});
	}
}
