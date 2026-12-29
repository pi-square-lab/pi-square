import { randomUUID } from "node:crypto";
import { mkdir, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import type { ProxyConfig } from "@pi-square/ai";
import { DesktopRuntimeHost } from "../../agent-runtime/desktop-runtime-host.js";
import { createManagedDesktopProject } from "../../agent-runtime/managed-project.js";
import type { ApplicationCacheNamespace } from "../../cache/application-cache-service.js";
import { DebugError } from "../types.js";
import { compileManagedEntries } from "./managed.js";

interface Verification {
	cache: ApplicationCacheNamespace;
	signal: AbortSignal;
	desktopRoot: string;
	baseUrl: string;
	headers?: Record<string, string>;
	resolveCredential(signal: AbortSignal): Promise<string | undefined>;
	proxy?: ProxyConfig;
	useProxy?: boolean;
}

/** 仅隔离 Debug。两次独立装配各允许一次派发，绝不把工作区或用户输入交给模型。 */
export async function runManagedConversation(options: Verification) {
	const { signal, cache, baseUrl, resolveCredential, proxy, useProxy } = options;
	const path = await cache.createTemporaryDirectory("durable-multi");
	let released = true;
	try {
		const cwd = await realpath(path),
			directory = join(cwd, "sessions");
		await mkdir(directory, { mode: 0o700 });
		await compileManagedEntries(cwd, options.desktopRoot, signal, ["text-host", "text-worker", "durable-directory"]);
		const family = randomUUID(),
			scope = { family, cwd, agentId: "coding-agent", revision: randomUUID(), subject: "managed-verification" };
		const config = { cwd, sessionDir: directory, executionMode: "sandbox" as const, sessionId: family };
		let sessionPath: string | undefined;
		let input = 0,
			output = 0;
		const first = { text: "Reply with OK only.", messageId: randomUUID() };
		let turn: string | undefined;
		for (const n of [1, 2]) {
			signal.throwIfAborted();
			const durable = createManagedDesktopProject({
				directory,
				entries: cwd,
				executionMode: "sandbox",
				scope,
				leases: new Map([[family, signal]]),
				model: {
					provider: "DS",
					id: "deepseek-flash",
					api: "openai-responses",
					name: "deepseek-flash",
					baseUrl,
					input: ["text"],
					reasoning: false,
					contextWindow: 8192,
					maxTokens: 64,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				},
				resolveCredential,
				proxy,
				useProxy,
				singleDispatch: true,
				verificationHeaders: options.headers,
			});
			const runtime = new DesktopRuntimeHost({
				durable,
				sessionBackend: {
					async createAssembly() {
						throw new Error("Unexpected fallback");
					},
				},
				decoratePromptRequest: async (_, r) => r,
			});
			released = false;
			try {
				const session = await runtime.createConversation({ ...config, sessionPath });
				if (
					!session.sessionPath ||
					(n === 2 && (session.sessionPath !== sessionPath || session.readMessages().length !== 2))
				)
					throw new DebugError("DEBUG_MULTI_HISTORY", "History mismatch");
				sessionPath = session.sessionPath;
				if (n === 2) {
					const replay = await session.prompt(first);
					if (replay.status !== "completed" || replay.turnId !== turn || session.readMessages().length !== 2)
						throw new DebugError("DEBUG_MULTI_RECEIPT", "Receipt mismatch");
				}
				signal.throwIfAborted();
				const receipt = await session.prompt(
					n === 1 ? first : { text: "Repeat the previous answer only.", messageId: randomUUID() },
				);
				const messages = session.readMessages();
				const answer = messages.at(-1);
				if (
					!receipt.turnId ||
					receipt.status !== "completed" ||
					messages.length !== n * 2 ||
					answer?.role !== "assistant" ||
					answer.stopReason !== "stop" ||
					answer.provider !== "DS" ||
					answer.model !== "deepseek-flash" ||
					!answer.content.some((p) => p.type === "text" && p.text.trim())
				)
					throw new DebugError(`DEBUG_MULTI_TURN_${n}`, "Managed verification turn failed", {
						round: n,
						status: receipt.status,
						messages: messages.length,
						stop: answer?.role === "assistant" ? answer.stopReason : "absent",
					});
				turn = receipt.turnId;
				input += answer.usage.input;
				output += answer.usage.output;
			} finally {
				await runtime.close().catch(() => {
					throw new DebugError("DEBUG_MULTI_SHUTDOWN", "Shutdown unconfirmed");
				});
				released = true;
			}
		}
		signal.throwIfAborted();
		return { status: "reopened", sameTurn: true, modelKey: "DS/deepseek-flash", messages: 4, input, output };
	} finally {
		if (released) await rm(path, { recursive: true, force: true, maxRetries: 3 });
	}
}
