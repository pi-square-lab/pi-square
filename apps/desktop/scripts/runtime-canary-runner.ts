import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import { ACTION_RPC_ENDPOINT_FILE_ENV, PI_SQUARE_HOME_ENV } from "@pi-square/action-rpc";
import { parseWikiPage } from "@pi-square/runtime-knowledge";
import { z } from "zod";
import {
	RUNTIME_CANARY_BATCH_PROMPT,
	RUNTIME_CANARY_FIRST_PROMPT,
	RUNTIME_CANARY_GENERATIONS,
	RUNTIME_CANARY_KNOWLEDGE_FAILURE_SOURCE_PATH,
	RUNTIME_CANARY_KNOWLEDGE_NO_PAGE_SOURCE_PATH,
	RUNTIME_CANARY_KNOWLEDGE_PENDING_SOURCE_PATH,
	RUNTIME_CANARY_KNOWLEDGE_SOURCE_PATH,
	RUNTIME_CANARY_MCP_PROMPT,
	RUNTIME_CANARY_QUESTION_PROMPT,
	RUNTIME_CANARY_RESTART_PROMPT,
	RUNTIME_CANARY_SCHEDULER_PROMPT,
	RUNTIME_CANARY_SECOND_PROMPT,
	runtimeCanaryExitReportSchema,
	runtimeCanaryHostStateSchema,
	noPageNotifications,
	providerFailureNotifications,
	type RuntimeCanaryKnowledgeContract,
	runtimeCanaryKnowledgeContractSchema,
	runtimeCanaryKnowledgeNotificationSchema,
	canaryProviderFailureSchema,
	runtimeCanaryRestartReportSchema,
	type RuntimeCanaryFixture,
	type RuntimeCanaryHostState,
	type RuntimeCanaryRestartReport,
} from "../src/main/app-debug/runtime-canary/contracts.js";
import {
	runRuntimeCanaryConversation,
	runRuntimeCanaryRestartedConversation,
	scheduleRuntimeCanaryQuit,
	runRuntimeCanaryConsumers,
	verifyRuntimeCanaryRestart,
	runRuntimeCanaryProject,
	type CanaryPhase,
	type CanarySession,
	knowledgeRounds,
	verifyKnowledgeProviderFailure,
	type RuntimeCanaryDebugInvoker,
	type RuntimeCanaryPendingQuestion,
} from "../src/main/app-debug/runtime-canary/runner.js";

import { canarySkillPrompt, verifyCanarySkillTurn } from "../src/main/app-debug/runtime-canary/skill-turn.js";
import { verifyCanaryHandoff } from "./runtime-canary-handoff.js";

const desktopRoot = join(import.meta.dirname, "..");
const repoRoot = join(desktopRoot, "..", "..");
const noPageSource = "Runtime Canary Knowledge No Page Source";
const actionCliSuccessSchema = z.object({ ok: z.literal(true), result: z.unknown() }).strict();
const knowledgeScanResultSchema = z
	.object({
		operation: z.literal("scan-now"),
		skipped: z.boolean(),
		reason: z.literal("no-model").optional(),
	})
	.loose();
const knowledgeManifestSchema = z
	.object({
		version: z.literal(1),
		pages: z.array(
			z
				.object({
					id: z.string(),
					path: z.string(),
					source_path: z.string(),
					source_hash: z.string(),
					orphaned_at: z.string().nullable(),
				})
				.strict(),
		),
	})
	.strict();
const knowledgeTagsSchema = z
	.object({
		version: z.literal(1),
		tags: z.record(z.string(), z.array(z.string())),
	})
	.strict();
const knowledgeFailureEntrySchema = z
	.object({
		source_hash: z.string(),
		source_path: z.string(),
		attempts: z.number().int().positive(),
		first_failed_at: z.string(),
		last_failed_at: z.string(),
		quarantined: z.boolean(),
	})
	.strict();
const knowledgeFailuresSchema = z
	.object({
		version: z.literal(1),
		entries: z.record(z.string(), knowledgeFailureEntrySchema),
	})
	.strict();
const cdpTargetSchema = z
	.object({
		type: z.string(),
		url: z.string(),
		webSocketDebuggerUrl: z.string().optional(),
	})
	.loose();
const cdpResponseSchema = z
	.object({
		id: z.number().optional(),
		error: z
			.object({
				message: z.string(),
			})
			.loose()
			.optional(),
		result: z
			.object({
				exceptionDetails: z.unknown().optional(),
				result: z
					.object({
						value: z.unknown().optional(),
					})
					.loose(),
			})
			.loose()
			.optional(),
	})
	.loose();
const knowledgeMonitorSchema = z.object({ knowledgeBase: runtimeCanaryKnowledgeContractSchema.shape.monitor.strip() });

if (import.meta.main) {
	try {
		await runCanary();
	} catch (error) {
		printJson({ ok: false, error: { message: error instanceof Error ? error.message : String(error) } });
		process.exitCode = 1;
	}
}

async function runCanary() {
	const statePath = readArgument("--state-file");
	const state = runtimeCanaryHostStateSchema.parse(JSON.parse(await readFile(statePath, "utf8")));
	if (state.desktopGeneration !== 1 || state.runtimeCanary.piSquareHome !== process.env[PI_SQUARE_HOME_ENV] ||
		state.runtimeCanary.agentDir !== join(state.runtimeCanary.piSquareHome, "agent") ||
		state.runtimeCanary.installedCliPath !== join(state.runtimeCanary.agentDir, "bin", process.platform === "win32" ? "pi-square.exe" : "pi-square") ||
		state.runtimeCanary.workspace !== join(dirname(state.runtimeCanary.piSquareHome), "workspace"))
		throw new Error("Expected a fresh Runtime Canary host");
	const endpointFilePath = join(state.runtimeCanary.piSquareHome, "action-server.json");
	await waitFor(
		() => existsSync(state.runtimeCanary.installedCliPath),
		180_000,
		"Timed out waiting for Desktop to install the standalone pi-square CLI",
	);
	if (!isOutside(repoRoot, state.runtimeCanary.installedCliPath)) {
		throw new Error(`Runtime Canary CLI must be installed outside the repository: ${state.runtimeCanary.installedCliPath}`);
	}
	const invokeDebug: RuntimeCanaryDebugInvoker = async (debugId, input) =>
		await runPiSquareDebug(
			state.runtimeCanary.installedCliPath,
			state.runtimeCanary.workspace,
			endpointFilePath,
			state.runtimeCanary.piSquareHome,
			debugId,
			input,
		);

	// Debug 没有新建项目族或领取 Skill 的窗口权限。等待操作员从原窗口发送，材料和提交另验。
	const waitForWindow = async (prompt: string) => {
		await waitFor(async () => {
			if (!isProcessAlive(state.hostPid)) throw new Error("Canary host exited before window submission");
			if (!existsSync(state.runtimeCanary.requestLogPath)) return false;
			const log = await readFile(state.runtimeCanary.requestLogPath, "utf8");
			return log.endsWith("\n") && log.includes(prompt);
		}, 180_000, `Timed out waiting for the operator to submit: ${prompt}`);
	};
	await waitForWindow(RUNTIME_CANARY_FIRST_PROMPT);
	const conversation = await runRuntimeCanaryConversation(invokeDebug, {
		cwd: state.runtimeCanary.workspace,
		modelKey: state.runtimeCanary.modelKey,
	});
	await waitForKnowledgeActionProvider(state, endpointFilePath);
	const successfulKnowledgeAction = startKnowledgeScan(state.runtimeCanary, endpointFilePath);
	const successfulKnowledgeResult = normalizeKnowledgeScan(
		parseSuccessfulKnowledgeScan(await successfulKnowledgeAction),
		"success",
	);
	await verifyKnowledgeSuccess(state.runtimeCanary);
	const first = await knowledgeRounds(invokeDebug, []);
	const pagePath = join(state.runtimeCanary.knowledgeRoot, "wiki", "runtime-canary", "page.md");
	const originalPage = await readFile(pagePath);

	const pendingRawPath = join(
		state.runtimeCanary.knowledgeRoot,
		"raws",
		RUNTIME_CANARY_KNOWLEDGE_PENDING_SOURCE_PATH,
	);
	await writeFile(pendingRawPath, "Runtime Canary Knowledge Pending Source", { flag: "wx" });
	const scan = new AbortController();
	const pendingKnowledgeAction = startKnowledgeScan(state.runtimeCanary, endpointFilePath, scan.signal);
	try {
		await waitForPendingKnowledge(pendingKnowledgeAction, async () => existsSync(state.runtimeCanary.requestLogPath) &&
			(await readFile(state.runtimeCanary.requestLogPath, "utf8")).includes(RUNTIME_CANARY_KNOWLEDGE_PENDING_SOURCE_PATH));
	} catch (error) {
		scan.abort();
		await Promise.allSettled([pendingKnowledgeAction]);
		throw error;
	}
	const { pending } = z.strictObject({ pending: z.uuid() }).parse(await invokeDebug("runtime-canary.evidence", { kind: "pending", success: first[0] }));
	const generations = [state];
	const quitDelays: number[] = [];
	const reports: RuntimeCanaryRestartReport[] = [];
	let pendingKnowledgeResult: ReturnType<typeof normalizeKnowledgeScan> | undefined;
	const restart = async (phase: CanaryPhase, activeSessions: readonly CanarySession[], question?: RuntimeCanaryPendingQuestion) => {
		if ((phase === "project") !== !!question) throw new Error("Missing or unexpected Canary handoff question");
		const previous = generations.at(-1)!;
		await writeFile(state.runtimeCanary.restartRequestPath, JSON.stringify({ phase, sessions: activeSessions, rounds: [...first, pending] }), { flag: "wx" });
		quitDelays.push(await scheduleRuntimeCanaryQuit(invokeDebug, question));
		let next: RuntimeCanaryHostState | undefined;
		await waitFor(async () => {
			if (!isProcessAlive(state.hostPid)) throw new Error(`Canary host exited after ${phase}`);
			if (!existsSync(state.runtimeCanary.restartReportPath) || !existsSync(endpointFilePath) || !existsSync(statePath)) return false;
			let candidate: RuntimeCanaryHostState;
			try {
				candidate = runtimeCanaryHostStateSchema.parse(JSON.parse(await readFile(statePath, "utf8")));
			} catch (error) {
				// 启动器先发布空 PID，再写入本代进程；只等待这个短暂窗口。
				if (error instanceof SyntaxError || error instanceof z.ZodError) return false;
				throw error;
			}
			if (candidate.desktopGeneration === previous.desktopGeneration) return false;
			const report = await readJsonFile(state.runtimeCanary.restartReportPath, runtimeCanaryRestartReportSchema);
			verifyRuntimeCanaryRestart(previous, candidate, generations.map((item) => item.desktopPid), report);
			reports.push(report);
			next = candidate;
			return true;
		}, 180_000, `Timed out waiting for Desktop after ${phase}`);
		if (!next) throw new Error("Missing Runtime Canary generation");
		if (phase === "conversation") {
			pendingKnowledgeResult = normalizeKnowledgeScan(
				parseSuccessfulKnowledgeScan(await pendingKnowledgeAction), "graceful abort",
			);
			await rm(pendingRawPath);
		}
		generations.push(next);
		// 已核对所有代的夹具、CLI 和端点路径完全一致；每次调用重新读取新代端点。
		return invokeDebug;
	};
	const { consumers, sessions, project } = await runRuntimeCanaryConsumers(
		invokeDebug,
		{
			workspace: state.runtimeCanary.workspace,
			modelKey: state.runtimeCanary.modelKey,
			conversation: { id: conversation.sessionId, path: conversation.sessionPath },
		},
		restart,
		async (prompt) => waitFor(async () => (await readFile(state.runtimeCanary.requestLogPath, "utf8")).includes(prompt),
			30_000, "Timed out waiting for authorized Canary provider request"),
	);
	await waitForWindow(canarySkillPrompt);
	const interactive = await runRuntimeCanaryProject(project, {
		cwd: state.runtimeCanary.workspace,
		modelKey: state.runtimeCanary.modelKey,
	}, await readFile(state.runtimeCanary.requestLogPath, "utf8"));
	sessions.push({ id: interactive.sessionId, path: interactive.sessionPath });
	const restartedInvokeDebug = await restart("project", sessions, interactive.pending);
	const activeRestartedState = generations.at(-1)!;
	if (!pendingKnowledgeResult || reports.length !== RUNTIME_CANARY_GENERATIONS - 1) throw new Error("Incomplete Runtime Canary restart sequence");
	const knowledgeRawsUnlocked = reports.every((report) => report.knowledgeRawsUnlocked);
	const afterAbort = await knowledgeRounds(restartedInvokeDebug, first);
	if (afterAbort[1] !== pending) throw new Error("Canary aborted round identity changed");
	const restartedConversation = await runRuntimeCanaryRestartedConversation(restartedInvokeDebug, {
		sessionId: conversation.sessionId,
		sessionPath: conversation.sessionPath,
		cwd: activeRestartedState.runtimeCanary.workspace,
		modelKey: activeRestartedState.runtimeCanary.modelKey,
	});
	z.tuple([z.strictObject({ id: z.literal(conversation.sessionId), kind: z.literal("conversation") })]).parse(
		await restartedInvokeDebug("runtime-canary.evidence", { kind: "conversation", id: conversation.sessionId }),
	);
	const knowledgeBaseline = await readKnowledgeNotificationAudit(activeRestartedState.cdpPort);
	await waitForKnowledgeActionProvider(activeRestartedState, endpointFilePath);
	const failedRawPath = join(
		activeRestartedState.runtimeCanary.knowledgeRoot,
		"raws",
		RUNTIME_CANARY_KNOWLEDGE_FAILURE_SOURCE_PATH,
	);
	await writeFile(failedRawPath, "Runtime Canary Knowledge Failure Source", { flag: "wx" });
	const injectionPath = join(dirname(state.runtimeCanary.piSquareHome), "knowledge-failure.json");
	if (existsSync(injectionPath)) throw new Error("Stale Canary provider evidence");
	const failedResult = await startKnowledgeScan(activeRestartedState.runtimeCanary, endpointFilePath);
	const { knowledgeRoot } = activeRestartedState.runtimeCanary;
	const afterFailure = await knowledgeRounds(restartedInvokeDebug, afterAbort);
	const failures = await readJsonFile(join(knowledgeRoot, "failures.json"), knowledgeFailuresSchema);
	const failedKnowledgeResult = verifyKnowledgeProviderFailure(
		failedResult,
		await readJsonFile(injectionPath, canaryProviderFailureSchema),
		Object.keys(failures.entries).length,
	);
	await verifyKnowledgeArtifacts(activeRestartedState.runtimeCanary);
	if (!(await readFile(pagePath)).equals(originalPage)) throw new Error("Provider failure changed the existing wiki page");
	const failedAudit = await readKnowledgeNotificationAudit(activeRestartedState.cdpPort);
	const failedEvents = providerFailureNotifications.parse(newKnowledgeNotifications(knowledgeBaseline, failedAudit));

	// 500 没有结算文件失败。先移除该轮独占的输入，再用独立样本验证正常结束但未产页的对账。
	await rm(failedRawPath);
	await writeFile(join(knowledgeRoot, "raws", RUNTIME_CANARY_KNOWLEDGE_NO_PAGE_SOURCE_PATH), noPageSource, { flag: "wx" });
	const noPageAction = await startKnowledgeScan(activeRestartedState.runtimeCanary, endpointFilePath);
	const noPageResult = normalizeKnowledgeScan(parseSuccessfulKnowledgeScan(noPageAction), "no page");
	const rounds = await knowledgeRounds(restartedInvokeDebug, afterFailure);
	const knowledgeArtifacts = await verifyKnowledgeFailureRecorded(activeRestartedState.runtimeCanary);
	if (!(await readFile(pagePath)).equals(originalPage)) throw new Error("No-page scan changed the existing wiki page");
	const observed = await readKnowledgeNotificationAudit(activeRestartedState.cdpPort);
	const noPageEvents = noPageNotifications.parse(newKnowledgeNotifications(failedAudit, observed));
	const finalQuitDelayMs = await scheduleRuntimeCanaryQuit(restartedInvokeDebug);

	await waitFor(
		() =>
			existsSync(state.runtimeCanary.exitReportPath) &&
			!existsSync(endpointFilePath) &&
			!isProcessAlive(state.hostPid) &&
			!isProcessAlive(state.runtimeCanary.providerPid),
		45_000,
		"Timed out waiting for the Desktop Runtime Canary to shut down",
	);

	const exitReport = runtimeCanaryExitReportSchema.parse(
		JSON.parse(await readFile(state.runtimeCanary.exitReportPath, "utf8")),
	);
	if (
		exitReport.desktopExitCode !== 0 ||
		generations.length !== RUNTIME_CANARY_GENERATIONS ||
		!exitReport.knowledgeRawsUnlocked ||
		exitReport.desktopExitCodes.length !== generations.length ||
		exitReport.desktopExitCodes.some((code) => code !== 0) ||
		exitReport.desktopProcessIds.length !== generations.length ||
		exitReport.restartCount !== generations.length - 1 ||
		exitReport.desktopProcessIds.some((pid, i) => pid !== generations[i].desktopPid) ||
		!exitReport.endpointRemoved ||
		!exitReport.providerStopped
	) {
		throw new Error(`Desktop Runtime Canary cleanup failed: ${JSON.stringify(exitReport)}`);
	}
	const sessionLocksReleased = await verifyCanaryHandoff(
		state.runtimeCanary.piSquareHome,
		join(desktopRoot, ".artifacts", "coding-agent", "dist"),
		{ phase: "final", sessions, rounds },
		4,
	);
	const providerRequests = await readFile(state.runtimeCanary.requestLogPath, "utf8");
	for (const prompt of [
		RUNTIME_CANARY_FIRST_PROMPT,
		RUNTIME_CANARY_SECOND_PROMPT,
		RUNTIME_CANARY_RESTART_PROMPT,
		RUNTIME_CANARY_MCP_PROMPT,
		RUNTIME_CANARY_QUESTION_PROMPT,
		RUNTIME_CANARY_SCHEDULER_PROMPT,
		RUNTIME_CANARY_BATCH_PROMPT,
		RUNTIME_CANARY_KNOWLEDGE_SOURCE_PATH,
		RUNTIME_CANARY_KNOWLEDGE_PENDING_SOURCE_PATH,
		RUNTIME_CANARY_KNOWLEDGE_FAILURE_SOURCE_PATH,
		RUNTIME_CANARY_KNOWLEDGE_NO_PAGE_SOURCE_PATH,
	]) {
		if (!providerRequests.includes(prompt)) {
			throw new Error(`Runtime Canary Provider did not observe prompt: ${prompt}`);
		}
	}
	verifyCanarySkillTurn(state.runtimeCanary.workspace, providerRequests);
	if (providerRequests.split(/\r?\n/).filter((line) => line.includes(RUNTIME_CANARY_KNOWLEDGE_FAILURE_SOURCE_PATH)).length !== 1) {
		throw new Error("Expected exactly one failed knowledge request");
	}
	const batchRequestCount = providerRequests
		.split(/\r?\n/)
		.filter((line) => line.includes(RUNTIME_CANARY_BATCH_PROMPT)).length;
	if (batchRequestCount !== 1) {
		throw new Error(`Runtime Canary started ${batchRequestCount} Batch provider requests; expected exactly one`);
	}
	const schedulerRequestCount = providerRequests
		.split(/\r?\n/)
		.filter((line) => line.includes(RUNTIME_CANARY_SCHEDULER_PROMPT)).length;
	if (schedulerRequestCount !== 1) {
		throw new Error(
			`Runtime Canary started ${schedulerRequestCount} Scheduler provider requests; expected exactly one`,
		);
	}
	const monitor = knowledgeMonitorSchema.parse(
		JSON.parse(await readFile(join(state.runtimeCanary.piSquareHome, "app-monitor", "summary.json"), "utf8")),
	);
	const knowledgeContract = runtimeCanaryKnowledgeContractSchema.parse({
		scans: {
			success: successfulKnowledgeResult,
			aborted: pendingKnowledgeResult,
			providerFailure: failedKnowledgeResult,
			noPage: noPageResult,
		},
		artifacts: knowledgeArtifacts.artifacts,
		failure: knowledgeArtifacts.failure,
		monitor: monitor.knowledgeBase,
		notifications: [...failedEvents, ...noPageEvents],
		processingRecordCount: rounds.length,
		lifecycle: {
			desktopRestarted: true,
			sessionLocksReleased,
			rawsUnlocked: knowledgeRawsUnlocked,
			endpointRemoved: true,
			providerStopped: true,
			desktopExitCode: exitReport.desktopExitCode,
		},
	});

	printJson({
		ok: true,
		result: {
			processingRecordFormat: "pi-durable-sqlite",
			knowledgeContract,
			...conversation,
			restartedMessageCount: restartedConversation.messageCount,
			...consumers,
			projectSessionId: interactive.sessionId,
			questionOperationId: interactive.questionOperationId,
			pendingQuestionOperationId: interactive.pending.operationId,
			firstQuitDelayMs: quitDelays[0],
			quitDelays,
			finalQuitDelayMs,
			installedCliPath: state.runtimeCanary.installedCliPath,
			firstDesktopPid: state.desktopPid,
			secondDesktopPid: generations[1].desktopPid,
			desktopProcessIds: exitReport.desktopProcessIds,
			desktopRestarted: true,
			sessionPersisted: existsSync(conversation.sessionPath),
			sessionLocksReleased,
			knowledgeRawsUnlocked,
			knowledgeFilesProcessed: monitor.knowledgeBase.filesProcessed,
			knowledgeFailureRecorded: true,
			knowledgeMonitorFilesFailed: monitor.knowledgeBase.filesFailed,
			endpointRemoved: true,
			providerStopped: true,
			desktopExitCode: exitReport.desktopExitCode,
		},
	});
}

interface ProcessResult {
	readonly code: number;
	readonly stdout: string;
	readonly stderr: string;
}

async function waitForKnowledgeActionProvider(
	state: RuntimeCanaryHostState,
	endpointFilePath: string,
): Promise<void> {
	await waitFor(
		async () => {
			const result = await runPiSquareAction(
				state.runtimeCanary.installedCliPath,
				state.runtimeCanary.workspace,
				endpointFilePath,
				state.runtimeCanary.piSquareHome,
				["search", "knowledge"],
			);
			return result.code === 0 && result.stdout.includes("knowledge.manage");
		},
		30_000,
		"Timed out waiting for the Knowledge Action provider",
	);
}

// 人工审批期限为 120 秒，另留出授权后建立请求的时间。提前拒绝不是待中止证据。
export async function waitForPendingKnowledge(action: Promise<ProcessResult>, dispatched: () => Promise<boolean>) {
	let ended = false;
	void action.then(() => { ended = true; }, () => { ended = true; });
	await waitFor(async () => {
		const seen = await dispatched();
		if (ended) throw new Error(`Pending Knowledge scan exited early with code ${(await action).code}`);
		return seen;
	}, 150_000, "Timed out waiting for the pending Knowledge provider request");
}

export function startKnowledgeScan(
	fixture: Pick<RuntimeCanaryFixture, "installedCliPath" | "workspace" | "piSquareHome">,
	endpointFilePath: string,
	signal?: AbortSignal,
): Promise<ProcessResult> {
	return runPiSquareAction(
		fixture.installedCliPath,
		fixture.workspace,
		endpointFilePath,
		fixture.piSquareHome,
		["run", "knowledge.manage", JSON.stringify({ operation: "scan-now" })],
		signal,
	);
}

// CDP 只读取脱敏通知；不选择对话框或代替用户批准任何操作。
async function readKnowledgeNotificationAudit(cdpPort: number) {
	const expression = `({ origin: performance.timeOrigin, events: globalThis.__runtimeCanaryKnowledgeAudit() })`;
	const schema = z.object({ origin: z.number(), events: z.array(runtimeCanaryKnowledgeNotificationSchema) }).strict();
	const targetResponse = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
	if (!targetResponse.ok) {
		throw new Error(`Unable to list Runtime Canary Renderer targets: HTTP ${targetResponse.status}`);
	}
	const targets = z.array(cdpTargetSchema).parse(await targetResponse.json());
	const target = targets.find(
		(candidate) =>
			candidate.type === "page" && candidate.webSocketDebuggerUrl !== undefined && isMainRendererUrl(candidate.url),
	);
	const targetWebSocketUrl = target?.webSocketDebuggerUrl;
	if (!targetWebSocketUrl) throw new Error("pi-square main Renderer CDP target was not found");

	return await new Promise<z.infer<typeof schema>>((resolve, reject) => {
		const requestId = 1;
		const socket = new WebSocket(targetWebSocketUrl);
		const timeout = setTimeout(() => {
			socket.close();
			reject(new Error("Timed out evaluating Runtime Canary Renderer expression"));
		}, 10_000);
		const finish = (operation: () => void): void => {
			clearTimeout(timeout);
			socket.close();
			operation();
		};
		socket.addEventListener("open", () => {
			socket.send(
				JSON.stringify({
					id: requestId,
					method: "Runtime.evaluate",
					params: {
						expression,
						awaitPromise: true,
						returnByValue: true,
					},
				}),
			);
		});
		socket.addEventListener("error", () => {
			finish(() => reject(new Error("Runtime Canary Renderer CDP connection failed")));
		});
		socket.addEventListener("message", (event) => {
			if (typeof event.data !== "string") return;
			const response = cdpResponseSchema.parse(JSON.parse(event.data));
			if (response.id !== requestId) return;
			if (response.error) {
				finish(() => reject(new Error(`Runtime Canary Renderer evaluation failed: ${response.error?.message}`)));
				return;
			}
			if (!response.result || response.result.exceptionDetails !== undefined) {
				finish(() =>
					reject(
						new Error(
							`Runtime Canary Renderer expression raised an exception: ${JSON.stringify(response.result?.exceptionDetails)}`,
						),
					),
				);
				return;
			}
			finish(() => {
				try {
					resolve(schema.parse(response.result?.result.value));
				} catch (error) {
					reject(error);
				}
			});
		});
	});
}

function isMainRendererUrl(url: string): boolean {
	return (
		url.startsWith("http://") &&
		!["/pet.html", "/onboarding.html"].some((entry) => url.includes(entry))
	);
}

function parseSuccessfulKnowledgeScan(result: ProcessResult): z.infer<typeof knowledgeScanResultSchema> {
	if (result.code !== 0) {
		throw new Error(
			`pi-square Knowledge Action failed with code ${result.code}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
		);
	}
	const envelope = actionCliSuccessSchema.parse(JSON.parse(result.stdout));
	return knowledgeScanResultSchema.parse(envelope.result);
}

function normalizeKnowledgeScan(
	result: z.infer<typeof knowledgeScanResultSchema>,
	label: string,
): { readonly operation: "scan-now"; readonly skipped: false } {
	if (result.skipped) {
		throw new Error(`Runtime Canary Knowledge ${label} scan was unexpectedly skipped`);
	}
	return { operation: result.operation, skipped: false };
}

async function runPiSquareAction(
	installedCliPath: string,
	cwd: string,
	endpointFilePath: string,
	piSquareHome: string,
	args: string[],
	signal?: AbortSignal,
): Promise<ProcessResult> {
	return await runProcess(installedCliPath, ["action", ...args], cwd, {
		...process.env,
		[ACTION_RPC_ENDPOINT_FILE_ENV]: endpointFilePath,
		[PI_SQUARE_HOME_ENV]: piSquareHome,
	}, signal);
}

async function verifyKnowledgeSuccess(fixture: RuntimeCanaryFixture): Promise<void> {
	await verifyKnowledgeArtifacts(fixture);
	const failures = await readJsonFile(join(fixture.knowledgeRoot, "failures.json"), knowledgeFailuresSchema);
	if (Object.keys(failures.entries).length !== 0) {
		throw new Error(`Runtime Canary Knowledge success recorded failures: ${JSON.stringify(failures)}`);
	}
}

async function verifyKnowledgeArtifacts(
	fixture: RuntimeCanaryFixture,
): Promise<RuntimeCanaryKnowledgeContract["artifacts"]> {
	const pagePath = join(fixture.knowledgeRoot, "wiki", "runtime-canary", "page.md");
	const [page, manifest, tags] = await Promise.all([
		readFile(pagePath, "utf8"),
		readJsonFile(join(fixture.knowledgeRoot, "manifest.json"), knowledgeManifestSchema),
		readJsonFile(join(fixture.knowledgeRoot, "tags.json"), knowledgeTagsSchema),
	]);
	const parsedPage = parseWikiPage(page);
	if (
		parsedPage.frontmatter.source_path !== RUNTIME_CANARY_KNOWLEDGE_SOURCE_PATH ||
		parsedPage.frontmatter.source_hash !== fixture.knowledgeSourceHash ||
		!parsedPage.body.includes("Processed by the selected Knowledge session.")
	) {
		throw new Error("Runtime Canary Knowledge wiki page does not match the deterministic Provider output");
	}
	if (
		manifest.pages.length !== 1 ||
		manifest.pages[0]?.source_path !== RUNTIME_CANARY_KNOWLEDGE_SOURCE_PATH ||
		manifest.pages[0]?.source_hash !== fixture.knowledgeSourceHash
	) {
		throw new Error(`Unexpected Runtime Canary Knowledge manifest: ${JSON.stringify(manifest)}`);
	}
	const sourcePathById = new Map(manifest.pages.map((entry) => [entry.id, entry.source_path]));
	const indexedSourcePaths = [
		...new Set(
			Object.values(tags.tags)
				.flat()
				.map((id) => sourcePathById.get(id) ?? `missing:${id}`),
		),
	].sort();
	if (!Object.hasOwn(tags.tags, "runtime-canary")) {
		throw new Error("Runtime Canary Knowledge tags index is missing the deterministic tag");
	}
	return {
		path: manifest.pages[0]?.path ?? "",
		source: parsedPage.frontmatter.source,
		sourcePath: parsedPage.frontmatter.source_path,
		sourceHash: parsedPage.frontmatter.source_hash,
		tags: [...parsedPage.frontmatter.tags].sort(),
		title: parsedPage.frontmatter.title,
		summary: parsedPage.frontmatter.summary,
		body: parsedPage.body,
		orphaned: parsedPage.frontmatter.orphaned_at !== null,
		manifestPageCount: manifest.pages.length,
		indexedSourcePaths,
	};
}

async function verifyKnowledgeFailureRecorded(fixture: RuntimeCanaryFixture): Promise<{
	readonly artifacts: RuntimeCanaryKnowledgeContract["artifacts"];
	readonly failure: RuntimeCanaryKnowledgeContract["failure"];
}> {
	const artifacts = await verifyKnowledgeArtifacts(fixture);
	const failures = await readJsonFile(join(fixture.knowledgeRoot, "failures.json"), knowledgeFailuresSchema);
	const failurePaths = Object.keys(failures.entries);
	const failure = failures.entries[RUNTIME_CANARY_KNOWLEDGE_NO_PAGE_SOURCE_PATH];
	if (
		failurePaths.length !== 1 ||
		!failure ||
		failure.source_hash !== createHash("sha256").update(noPageSource).digest("hex")
	) {
		throw new Error(`Unexpected Runtime Canary Knowledge failure record: ${JSON.stringify(failures)}`);
	}
	return {
		artifacts,
		failure: runtimeCanaryKnowledgeContractSchema.shape.failure.parse({
			sourcePath: failure.source_path,
			attempts: failure.attempts,
			quarantined: failure.quarantined,
		}),
	};
}

type KnowledgeAudit = Awaited<ReturnType<typeof readKnowledgeNotificationAudit>>;

function newKnowledgeNotifications(before: KnowledgeAudit, after: KnowledgeAudit) {
	if (
		before.origin !== after.origin ||
		JSON.stringify(before.events) !== JSON.stringify(after.events.slice(0, before.events.length))
	) {
		throw new Error("Runtime Canary Knowledge observation was interrupted");
	}
	return after.events.slice(before.events.length);
}


async function readJsonFile<T>(path: string, schema: z.ZodType<T>): Promise<T> {
	return schema.parse(JSON.parse(await readFile(path, "utf8")));
}

async function runPiSquareDebug(
	installedCliPath: string,
	cwd: string,
	endpointFilePath: string,
	piSquareHome: string,
	debugId: string,
	input: unknown,
): Promise<unknown> {
	const result = await runProcess(installedCliPath, ["debug", "run", debugId, JSON.stringify(input)], cwd, {
		...process.env,
		[ACTION_RPC_ENDPOINT_FILE_ENV]: endpointFilePath,
		[PI_SQUARE_HOME_ENV]: piSquareHome,
	});
	if (result.code !== 0) {
		throw new Error(
			`pi-square CLI failed with code ${result.code}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
		);
	}
	const parsed = JSON.parse(result.stdout) as { ok?: unknown; result?: unknown };
	if (parsed.ok !== true) throw new Error(`pi-square CLI returned an unsuccessful response: ${result.stdout}`);
	return parsed.result;
}

async function runProcess(
	command: string,
	args: string[],
	cwd: string,
	env: NodeJS.ProcessEnv,
	cancellation?: AbortSignal,
): Promise<{ code: number; stdout: string; stderr: string }> {
	return await new Promise((resolve, reject) => {
		const child = spawn(command, args, {
			cwd,
			env,
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
		const stop = () => child.kill();
		if (cancellation?.aborted) stop();
		else cancellation?.addEventListener("abort", stop, { once: true });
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
			cancellation?.removeEventListener("abort", stop);
			if (signal) {
				reject(new Error(`${command} exited with signal ${signal}\nstderr:\n${stderr}`));
				return;
			}
			resolve({ code: code ?? 1, stdout: stdout.trim(), stderr: stderr.trim() });
		});
	});
}

async function waitFor(
	predicate: () => boolean | Promise<boolean>,
	timeoutMs: number,
	message: string,
): Promise<void> {
	const startedAt = Date.now();
	while (!(await predicate())) {
		if (Date.now() - startedAt >= timeoutMs) throw new Error(message);
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
}

function isOutside(parent: string, candidate: string): boolean {
	const pathFromParent = relative(parent, candidate);
	return pathFromParent.startsWith("..") || isAbsolute(pathFromParent);
}

function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function readArgument(name: string): string {
	const index = process.argv.indexOf(name);
	const value = index === -1 ? undefined : process.argv[index + 1];
	if (!value) throw new Error(`Missing ${name}`);
	return value;
}

function printJson(value: unknown): void {
	process.stdout.write(`${JSON.stringify(value)}\n`);
}
