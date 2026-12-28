import { randomUUID } from "node:crypto";
import { extname } from "node:path";
import {
	type CodingAgentBootstrap,
	type CodingAgentExtensionEventCompatibilityProfile,
	prepareCodingAgentPrintInvocation,
	resolveCodingAgentExtensionCompatibility,
	resolveCodingAgentInitialModel,
	runPrintMode,
} from "@tengen/coding-agent/bootstrap";
import { migrateCodingAgentHistoricalSession } from "@tengen/coding-agent/historical-sessions";
import { runRpcModeWithCapabilities } from "@tengen/coding-agent/rpc";
import { InitializationRollbackScope } from "@tengen/runtime-core";
import { resolveSessionIdFromPath } from "@tengen/runtime-node/conversation";
import { createCliCodingAgentBootstrap } from "../../coding-agent-bootstrap.js";
import { processCliFileArguments } from "../../file-processor.js";
import { createCliHistoricalSessionHost } from "../../historical-session-host.js";
import { readPipedStdin } from "../../piped-stdin.js";
import { nodePrintOutput } from "../../print-output.js";
import { CliPrintSessionAdapter } from "../../print-session-adapter.js";
import { resolveImSessionPath } from "../im-session-selection.js";
import { NodeRpcJsonlTransport } from "../node-rpc-jsonl-transport.js";
import {
	CLI_RUNTIME_HOST_STARTUP_FAILURE,
	type CliSessionAssembly,
	type CliWorkerAssembly,
	createCliSessionAssembly,
} from "./cli-session-assembly.js";
import { createRpcRuntimeCapabilities } from "./rpc-runtime-capabilities.js";
import type {
	CreateImRuntimeHostOptions,
	PrepareRuntimeHostOptions,
	PrintRuntimeHostPreparation,
	PrintRuntimeHostReady,
	RpcRuntimeHostPreparation,
	RpcRuntimeHostReady,
} from "./runtime-host-contract.js";

export type {
	CreateImRuntimeHostOptions,
	PrepareRuntimeHostOptions,
	PrintRuntimeHostPreparation,
	PrintRuntimeHostReady,
	RpcRuntimeHostExtensionIncompatible,
	RpcRuntimeHostPreparation,
	RpcRuntimeHostReady,
	RpcRuntimeHostSessionIncompatible,
} from "./runtime-host-contract.js";

export const CLI_EXTENSION_EVENT_COMPATIBILITY_PROFILE = {
	input: "supported",
	before_agent_start: "supported",
	resources_discover: "supported",
	session_start: "supported",
	session_shutdown: "supported",
	session_before_switch: "supported",
	session_switch: "supported",
	session_before_fork: "supported",
	session_fork: "supported",
	session_before_tree: "supported",
	session_tree: "supported",
	session_before_compact: "supported",
	session_compact: "supported",
	agent_start: "supported",
	agent_end: "supported",
	turn_start: "supported",
	turn_end: "supported",
	message_start: "supported",
	message_update: "supported",
	message_end: "supported",
	context: "supported",
	tool_call: "supported",
	tool_result: "supported",
	tool_execution_start: "supported",
	tool_execution_update: "supported",
	tool_execution_phase: "supported",
	tool_execution_end: "supported",
	model_select: "supported",
	user_bash: "inapplicable",
} as const satisfies CodingAgentExtensionEventCompatibilityProfile;

/** 构建启用 Host Bridge 的 IM Runtime Host。 */
export async function createImRuntimeHost(options: CreateImRuntimeHostOptions): Promise<RpcRuntimeHostPreparation> {
	const bootstrap = await createCliCodingAgentBootstrap(options);
	return prepareImRuntimeHost({ ...options, bootstrap });
}

export async function prepareImRuntimeHost(options: PrepareRuntimeHostOptions): Promise<RpcRuntimeHostPreparation> {
	return prepareRuntimeHost(options, "im", "rpc");
}

export async function prepareRpcRuntimeHost(options: PrepareRuntimeHostOptions): Promise<RpcRuntimeHostPreparation> {
	return prepareRuntimeHost(options, "rpc", "rpc");
}

export async function preparePrintRuntimeHost(
	options: PrepareRuntimeHostOptions,
): Promise<PrintRuntimeHostPreparation> {
	return prepareRuntimeHost(options, "rpc", "print");
}

async function prepareRuntimeHost(
	options: PrepareRuntimeHostOptions,
	backend: "im",
	intent: "rpc",
): Promise<RpcRuntimeHostPreparation>;
async function prepareRuntimeHost(
	options: PrepareRuntimeHostOptions,
	backend: "rpc",
	intent: "rpc",
): Promise<RpcRuntimeHostPreparation>;
async function prepareRuntimeHost(
	options: PrepareRuntimeHostOptions,
	backend: "rpc",
	intent: "print",
): Promise<PrintRuntimeHostPreparation>;
async function prepareRuntimeHost(
	options: PrepareRuntimeHostOptions,
	backend: "rpc" | "im",
	intent: "rpc" | "print",
): Promise<RpcRuntimeHostPreparation | PrintRuntimeHostPreparation> {
	const { bootstrap } = options;
	const { parsed } = bootstrap;
	assertRuntimeInvocation(bootstrap, backend, intent);

	const extensionCompatibility = resolveCodingAgentExtensionCompatibility(bootstrap.extensionRequirements, {
		runtimeActions: true,
		eventProfile: CLI_EXTENSION_EVENT_COMPATIBILITY_PROFILE,
		tools: true,
		commands: true,
		inapplicableRuntimeCapabilities: ["shortcut", "message-renderer"],
	});
	if (!extensionCompatibility.compatible) {
		return {
			kind: "extension-incompatible",
			bootstrap,
			sessionPath: parsed.session,
			extensionCompatibility,
		};
	}

	const { durable } = options;
	if (
		durable &&
		(durable.runtime.executionMode !== "sandbox" ||
			(intent === "print" && !durable.runtime.textPrint) ||
			(durable.runtime.imText
				? backend !== "im" || !parsed.enableHostBridge || parsed.scenario !== "im-claw"
				: backend !== "rpc" || parsed.enableHostBridge || (parsed.scenario && parsed.scenario !== "cli")))
	) {
		throw new Error("Durable CLI requires explicit sandbox and plain RPC mode");
	}
	if (durable?.workerOnly && intent === "rpc" && (parsed.print || parsed.fileArgs.length || parsed.messages.length))
		throw new Error("A bound RPC Worker accepts input only through RPC");
	const newSessions = durable?.newSessions ?? "kernel";
	const mixed = durable?.runtime.openDirectory(bootstrap.cwd, options.conversationDir, newSessions);
	const sessionCatalog = mixed?.catalog ?? options.sessionCatalog;
	let sessionPath = await resolveImSessionPath({
		explicitSessionPath: parsed.session,
		continueSession: parsed.continue === true,
		cwd: bootstrap.cwd,
		sessionDir: options.conversationDir,
		sessionCatalog,
	});
	if (!sessionPath) mixed?.requireCreation();
	const row = sessionPath ? await mixed?.resolveDurable(sessionPath) : undefined;
	const useWorker = sessionPath ? !!row : newSessions === "durable";
	if (durable?.workerOnly && !useWorker) throw new Error("Managed agent requires a bound Worker session");
	if (mixed && intent === "print") {
		if (!useWorker) throw new Error("Managed print requires a bound Worker session");
		if (parsed.fileArgs.length) throw new Error("Managed print does not accept file arguments");
	}
	if (mixed?.imText && !useWorker) throw new Error("Managed IM requires a bound Worker session");
	if (useWorker) assertWorkerInvocation(options);
	// 空管道不能消耗一次性的预授权 ID。停发和文件参数检查必须先于读取 stdin。
	const printOptions = durable?.workerOnly && intent === "print" ? await readPrintOptions(bootstrap, true) : undefined;
	if (!sessionPath && printOptions) mixed?.requireCreation();
	if (useWorker && mixed?.matchesModel && !sessionPath && !options.createSessionId)
		throw new Error("A preauthorized CLI session ID is required");
	let sessionId =
		row?.id ?? resolveSessionId(options.conversationDir, sessionPath, options.createSessionId ?? randomUUID);
	if (!sessionId) {
		if (!sessionPath) throw new Error("Historical session import requires a source path");
		if (mixed && !(await mixed.catalog.ownsSession(sessionPath))) throw new Error("Unowned historical session");
		const host = createCliHistoricalSessionHost({ cwd: bootstrap.cwd, agentDir: bootstrap.agentDir });
		const migration = await migrateCodingAgentHistoricalSession(
			sessionPath,
			options.conversationDir,
			mixed ? { ...host, migrate: mixed.migrateLegacy } : host,
		);
		if (migration.kind === "session-incompatible") {
			return {
				kind: "session-incompatible",
				bootstrap,
				sessionPath,
				sessionCompatibility: migration,
			};
		}
		sessionPath = migration.targetPath;
		sessionId = migration.targetSessionId;
	}

	const initial = await resolveCodingAgentInitialModel(bootstrap);
	if (initial.warning) console.warn(initial.warning);
	if (initial.error) throw new Error(initial.error);
	if (!initial.model) throw new Error("No models available for Agent Runtime");
	if (useWorker && mixed?.matchesModel && !mixed.matchesModel(initial.model))
		throw new Error("CLI model differs from the bound text model");
	if (parsed.apiKey) bootstrap.authStorage.setRuntimeApiKey(initial.model.provider, parsed.apiKey);

	const assembly = await createCliSessionAssembly({
		bootstrap,
		conversationDir: options.conversationDir,
		sessionCatalog,
		mixed,
		useWorker,
		sessionId,
		...(sessionPath ? { sessionPath } : {}),
		initialModel: initial.model,
		initialThinkingLevel: initial.thinkingLevel,
		backend,
		intent,
		createSessionId: options.createSessionId ?? randomUUID,
		ownership: options.ownership,
		createPluginRuntime: options.createPluginRuntime,
	});
	if (intent === "print") return createPrintRuntimeHostReady(bootstrap, assembly, printOptions);
	const capabilities = await createRpcRuntimeCapabilities({
		bootstrap,
		assembly,
		backend,
		htmlExporter: options.htmlExporter,
		controlled: !!mixed,
		captureImBridge: mixed?.captureImBridge,
	});
	return {
		kind: "rpc",
		bootstrap,
		get session() {
			return assembly.sessionHost.readSession();
		},
		...(assembly.worker
			? { worker: true as const, observations: assembly.observations }
			: { worker: false as const, runtime: assembly.runtime, observations: assembly.runtime.observations }),
		capabilities,
	};
}

export async function runImRuntimeHost(prepared: RpcRuntimeHostReady): Promise<never> {
	return runNodeRpcMode(prepared, true);
}

export async function runRpcRuntimeHost(prepared: RpcRuntimeHostReady): Promise<never> {
	return runNodeRpcMode(prepared, prepared.bootstrap.parsed.enableHostBridge === true);
}

/** 在嵌入入口等待 JSONL 关闭及资源清理，不能通过 process.exit 跳过调用方的进程组释放。 */
export function runEmbeddedRpcMode(prepared: RpcRuntimeHostReady, enableHostBridge: boolean): Promise<void> {
	return new Promise((resolve, reject) => {
		void runNodeRpcMode(prepared, enableHostBridge, (code) => {
			if (code) reject(new Error(`Embedded RPC exited with code ${code}`));
			else resolve();
		}).catch(reject);
	});
}

function runNodeRpcMode(
	prepared: RpcRuntimeHostReady,
	enableHostBridge: boolean,
	exit: (code: number) => void = (code) => process.exit(code),
): Promise<never> {
	return runRpcModeWithCapabilities(prepared.capabilities, {
		transport: new NodeRpcJsonlTransport(process.stdin, process.stdout),
		exit,
		createRequestId: randomUUID,
		enableHostBridge,
	});
}

async function readPrintOptions(bootstrap: CodingAgentBootstrap, worker: boolean) {
	const invocation = await prepareCodingAgentPrintInvocation({
		parsed: bootstrap.parsed,
		autoResizeImages: bootstrap.settingsManager.getImageAutoResize(),
		readStdin: readPipedStdin,
		processFiles: processCliFileArguments,
	});
	if (invocation.kind === "interactive-unsupported") {
		throw new Error("交互式终端模式已移除。请使用 --print 进行单次执行，或使用 Tengen 桌面应用。");
	}
	if (worker && (!invocation.options.messages?.length || invocation.options.messages.some((text) => !text.trim())))
		throw new Error("Managed print requires a prompt");
	return invocation.options;
}

export async function runPrintRuntimeHost(prepared: PrintRuntimeHostReady): Promise<void> {
	try {
		const options = prepared.printOptions ?? (await readPrintOptions(prepared.bootstrap, prepared.worker));
		await runPrintMode(prepared.printSession, options, nodePrintOutput);
	} finally {
		await prepared.printSession.dispose();
	}
}

async function createPrintRuntimeHostReady(
	bootstrap: CodingAgentBootstrap,
	assembly: CliSessionAssembly | CliWorkerAssembly,
	printOptions?: PrintRuntimeHostReady["printOptions"],
): Promise<PrintRuntimeHostReady> {
	const rollback = new InitializationRollbackScope();
	const dismissAssemblyRollback = rollback.defer({
		id: "cli-session-assembly",
		rollback: () => assembly.dispose(),
	});
	try {
		const printSession = new CliPrintSessionAdapter({ sessionHost: assembly.sessionHost });
		dismissAssemblyRollback();
		rollback.commit();
		return {
			kind: "print",
			bootstrap,
			get session() {
				return assembly.sessionHost.readSession();
			},
			...(assembly.worker ? { worker: true as const } : { worker: false as const, runtime: assembly.runtime }),
			printSession,
			...(printOptions && { printOptions }),
		};
	} catch (error) {
		return rollback.rollback(error, CLI_RUNTIME_HOST_STARTUP_FAILURE);
	}
}

function assertRuntimeInvocation(
	bootstrap: PrepareRuntimeHostOptions["bootstrap"],
	backend: "rpc" | "im",
	intent: "rpc" | "print",
): void {
	const { parsed } = bootstrap;
	if (intent === "rpc" && parsed.mode !== "rpc") throw new Error("Agent Runtime requires --mode rpc");
	if (intent === "print" && parsed.mode === "rpc") throw new Error("Print Runtime does not support RPC mode");
	if (intent === "print" && backend === "im") throw new Error("IM Runtime only supports RPC mode");
	if (backend === "im" && !parsed.enableHostBridge) {
		throw new Error("IM Runtime requires --enable-host-bridge");
	}
	if (parsed.resume) throw new Error("--resume is no longer supported; use --continue or --session");
	if (backend === "im" && parsed.scenario && parsed.scenario !== "im-claw") {
		throw new Error(`IM Runtime requires scenario im-claw, received ${parsed.scenario}`);
	}
}

// Worker 的策略、工具和模型由各自受信入口绑定；不忽略 CLI 限制，也不向子进程转发产品对象。
function assertWorkerInvocation({ bootstrap, createPluginRuntime }: PrepareRuntimeHostOptions) {
	const { parsed } = bootstrap;
	if (
		parsed.noTools ||
		parsed.tools ||
		parsed.allTools ||
		parsed.model ||
		parsed.models ||
		parsed.provider ||
		parsed.apiKey !== undefined ||
		parsed.thinking ||
		parsed.noSession ||
		parsed.memoryMode ||
		parsed.memoryFile ||
		parsed.systemPrompt ||
		parsed.appendSystemPrompt ||
		parsed.extensions ||
		parsed.skills ||
		parsed.promptTemplates ||
		parsed.noSkills ||
		parsed.noPromptTemplates ||
		parsed.offline ||
		parsed.unknownFlags.size ||
		bootstrap.extensionsResult.extensions.length ||
		createPluginRuntime
	)
		throw new Error("Unsupported CLI override for a bound Durable Worker");
}

function resolveSessionId(
	conversationDir: string,
	sessionPath: string | undefined,
	createSessionId: () => string,
): string | undefined {
	if (!sessionPath) return createSessionId();
	const sessionId = resolveSessionIdFromPath(conversationDir, sessionPath);
	if (sessionId) return sessionId;
	if (sessionPath.endsWith(".conversation.jsonl")) {
		throw new Error(`Invalid Runtime conversation path: ${sessionPath}`);
	}
	if (extname(sessionPath) === ".jsonl") return undefined;
	throw new Error(`Unsupported session path: ${sessionPath}`);
}
