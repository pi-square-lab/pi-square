import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { runtimeCanarySuccessEnvelopeSchema } from "../src/main/app-debug/runtime-canary/contracts.js";
import { assertCanaryOwner } from "./ui-verification-canary.js";
import { createProfileEnvironment, createWorkspaceId, resolveProfileLayout } from "./ui-verification-profile.js";

const desktopRoot = join(import.meta.dirname, "..");
const runId = randomUUID();
const workspaceId = createWorkspaceId(realpathSync(join(desktopRoot, "..", "..")));
const isolated = createProfileEnvironment(resolveProfileLayout({ profile: "fresh", workspaceId, runId }));
const verificationStatusSchema = z
	.object({
		hostPid: z.number().int().positive().nullable(),
		running: z.boolean(),
	})
	.loose();

try {
	await ensureNoVerificationHost();
	const result = await runRuntimeCanary();
	printJson(result);
} catch (error) {
	printJson({
		ok: false,
		error: {
			code: "RUNTIME_CANARY_ACCEPTANCE_ERROR",
			message: error instanceof Error ? error.message : String(error),
		},
	});
	process.exitCode = 1;
}

async function runRuntimeCanary(): Promise<z.infer<typeof runtimeCanarySuccessEnvelopeSchema>> {
	const host = spawn(process.execPath, ["scripts/ui-verification.mjs", "serve", "--profile", "fresh", "--runtime-canary", "--run-id", runId], {
		cwd: desktopRoot,
		env: { ...isolated, npm_execpath: process.env.npm_execpath },
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: true,
	});
	let hostOutput = "";
	host.stdout.on("data", (chunk: Buffer) => {
		hostOutput = appendTail(hostOutput, chunk.toString("utf8"));
	});
	host.stderr.on("data", (chunk: Buffer) => {
		hostOutput = appendTail(hostOutput, chunk.toString("utf8"));
	});
	try {
		await waitForVerificationReady(host, runId);
		const debug = await runProcess(["debug", "--run-id", runId, "runtime-canary"], host.pid);
		if (debug.code !== 0) {
			throw new Error(`Runtime Canary failed with code ${debug.code}\n${debug.stdout}\n${debug.stderr}\n${hostOutput}`);
		}
		const envelope = parseJsonLine(debug.stdout, runtimeCanarySuccessEnvelopeSchema);
		await waitForHostExit(host, 30_000);
		if (host.exitCode !== 0) {
			throw new Error(`Runtime Canary host exited with code ${host.exitCode}\n${hostOutput}`);
		}
		return envelope;
	} catch (error) {
		// 不按共享状态文件停止宿主：失败时另一轮可能已取得 Fresh 路径。
		if (host.pid && host.exitCode === null && host.signalCode === null) {
			try {
				if (process.platform === "win32") {
					const result = spawnSync("taskkill", ["/PID", String(host.pid), "/T", "/F"], { windowsHide: true, timeout: 15_000 });
					if (result.error) throw result.error;
				} else host.kill("SIGTERM");
				await waitForHostExit(host, 10_000);
			} catch (cleanup) {
				throw new AggregateError([error, cleanup], "Runtime Canary failed and host exit was not confirmed");
			}
		}
		throw error;
	}
}

async function ensureNoVerificationHost(): Promise<void> {
	const status = await runProcess(["status"]);
	const parsed = parseJsonLine(status.stdout, verificationStatusSchema);
	if (parsed.hostPid !== null) {
		throw new Error(`UI verification host is already active with pid ${parsed.hostPid}`);
	}
}

async function waitForVerificationReady(host: ChildProcess, runId: string): Promise<void> {
	const startedAt = Date.now();
	while (Date.now() - startedAt < 120_000) {
		if (host.exitCode !== null || host.signalCode !== null) {
			throw new Error("UI verification host exited before becoming ready");
		}
		const status = await runProcess(["status"]);
		const parsed = parseJsonLine(status.stdout, verificationStatusSchema);
		if (parsed.hostPid !== null) assertCanaryOwner(parsed, host.pid, runId);
		if (status.code === 0 && parsed.running && parsed.hostPid !== null) return;
		await delay(500);
	}
	throw new Error("Timed out waiting for the UI verification host");
}

async function waitForHostExit(host: ChildProcess, timeoutMs: number): Promise<void> {
	if (host.exitCode !== null || host.signalCode !== null) return;
	await new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("Timed out waiting for UI verification host to exit")), timeoutMs);
		host.once("exit", () => {
			clearTimeout(timer);
			resolve();
		});
	});
}

async function runProcess(
	args: string[],
	ownerPid?: number,
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
	return await new Promise((resolve, reject) => {
		const command = process.execPath;
		const child = spawn(command, ["scripts/ui-verification.mjs", ...args], {
			cwd: desktopRoot,
			env: { ...isolated, PI_SQUARE_VERIFY_OWNER_PID: ownerPid?.toString() },
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk: string) => {
			stderr += chunk;
		});
		child.once("error", reject);
		child.once("close", (code, signal) => {
			if (signal) {
				reject(new Error(`${command} exited with signal ${signal}\n${stderr}`));
				return;
			}
			resolve({ code: code ?? 1, stdout: stdout.trim(), stderr: stderr.trim() });
		});
	});
}

function parseJsonLine<T>(stdout: string, schema: z.ZodType<T>): T {
	for (const line of stdout.split(/\r?\n/).reverse()) {
		const candidate = line.trim();
		if (!candidate.startsWith("{") || !candidate.endsWith("}")) continue;
		try {
			return schema.parse(JSON.parse(candidate));
		} catch {
			// Continue past pnpm command traces and unrelated JSON logs.
		}
	}
	throw new Error(`Command did not return the expected JSON contract:\n${stdout}`);
}

function appendTail(current: string, next: string): string {
	return `${current}${next}`.slice(-50_000);
}

function delay(milliseconds: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function printJson(value: unknown): void {
	process.stdout.write(`${JSON.stringify(value)}\n`);
}
