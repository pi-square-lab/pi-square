import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { getModelReasoningPreset } from "@pi-square/ai";
import {
	type CodingAgentBootstrap,
	type CodingAgentExtensionEventCompatibilityProfile,
	prepareCodingAgentPrintInvocation,
	resolveCodingAgentExtensionCompatibility,
	resolveCodingAgentInitialModel,
	runPrintMode,
} from "@pi-square/coding-agent/bootstrap";
import { isCliBundle } from "@pi-square/coding-agent/config";
import { runRpcModeWithCapabilities } from "@pi-square/coding-agent/rpc";
import { InitializationRollbackScope } from "@pi-square/runtime-core";
import { createCliCodingAgentBootstrap } from "../../coding-agent-bootstrap.js";
import { processCliFileArguments } from "../../file-processor.js";
import { readPipedStdin } from "../../piped-stdin.js";
import { nodePrintOutput } from "../../print-output.js";
import { CliPrintSessionAdapter } from "../../print-session-adapter.js";
import { resolveImSessionPath } from "../im-session-selection.js";
import { NodeRpcJsonlTransport } from "../node-rpc-jsonl-transport.js";
import {
	CLI_RUNTIME_HOST_STARTUP_FAILURE,
	type CliWorkerAssembly,
	createCliSessionAssembly,
} from "./cli-session-assembly.js";
import { createRpcRuntimeCapabilities } from "./rpc-runtime-capabilities.js";
import {
	assertNoRetiredHostOverrides,
	type CreateImRuntimeHostOptions,
	type PrepareRuntimeHostOptions,
	type PrintRuntimeHostPreparation,
	type PrintRuntimeHostReady,
	type RpcRuntimeHostPreparation,
	type RpcRuntimeHostReady,
} from "./runtime-host-contract.js";

export type {
	CreateImRuntimeHostOptions,
	PrepareRuntimeHostOptions,
	PrintRuntimeHostPreparation,
	PrintRuntimeHostReady,
	RpcRuntimeHostExtensionIncompatible,
	RpcRuntimeHostPreparation,
	RpcRuntimeHostReady,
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
	assertNoRetiredHostOverrides(options);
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
	if (intent === "rpc" && (parsed.print || parsed.fileArgs.length || parsed.messages.length))
		throw new Error("A bound RPC Worker accepts input only through RPC");
	if (durable?.newSessions !== undefined && durable.newSessions !== "durable")
		throw new Error("Managed agent requires a bound Worker session");
	assertWorkerInvocation(options, backend);
	const thinkingLevel = parsed.thinking;
	if (intent === "print" && parsed.fileArgs.length) throw new Error("Managed print does not accept file arguments");
	const supplied = durable?.runtime.openDirectory(bootstrap.cwd, options.conversationDir);
	const selected =
		supplied &&
		(await resolveImSessionPath({
			explicitSessionPath: parsed.session,
			continueSession: parsed.continue === true,
			cwd: bootstrap.cwd,
			sessionDir: options.conversationDir,
			sessionCatalog: supplied.catalog,
		}));
	if (!selected) supplied?.requireCreation();
	const row = selected ? await supplied?.resolveDurable(selected) : undefined;
	if (selected && !row) throw new Error("Managed agent requires a bound Worker session");
	// 空输入不签发会话，也不启动默认进程组。
	const printOptions =
		(!durable || durable.workerOnly) && intent === "print" ? await readPrintOptions(bootstrap) : undefined;
	if (!selected && printOptions) supplied?.requireCreation();
	if (supplied?.matchesModel && !selected && !options.createSessionId)
		throw new Error("A preauthorized CLI session ID is required");
	const initial = await resolveCodingAgentInitialModel(bootstrap);
	if (initial.warning) console.warn(initial.warning);
	if (initial.error) throw new Error(initial.error);
	if (!initial.model) throw new Error("No models available for Agent Runtime");
	// 解析后的默认档可能已被归一化为 off；显式选择必须按原值核对，不能改写模型及绑定修订。
	if (thinkingLevel !== undefined) {
		const levels = initial.model.reasoning ? getModelReasoningPreset(initial.model)?.levels : ["off"];
		if (!levels?.includes(thinkingLevel)) throw new Error("Unsupported IM thinking level for selected model");
	}
	if (supplied?.matchesModel && !supplied.matchesModel(initial.model))
		throw new Error("CLI model differs from the bound text model");
	if (parsed.apiKey) bootstrap.authStorage.setRuntimeApiKey(initial.model.provider, parsed.apiKey);
	const owned = supplied
		? undefined
		: await (await import("../../durable/default-runtime.js")).startDefaultCliRuntime(
				bootstrap,
				options.conversationDir,
				options.durableEntries ?? (isCliBundle ? import.meta.dirname : resolve(import.meta.dirname, "../..")),
				initial.model,
				backend === "im",
			);
	const rollback = new InitializationRollbackScope();
	if (owned) rollback.defer({ id: "cli-process-group", rollback: owned.close });
	let assembly: CliWorkerAssembly;
	try {
		const directory = supplied ?? owned?.runtime.openDirectory(bootstrap.cwd, options.conversationDir);
		if (!directory) throw new Error("Missing Durable CLI binding");
		const sessionId = row?.id ?? owned?.sessionId ?? (options.createSessionId ?? randomUUID)();
		assembly = await createCliSessionAssembly({
			cwd: bootstrap.cwd,
			directory,
			sessionId,
			sessionPath: selected ?? owned?.sessionPath,
			thinkingLevel,
			closeGroup: owned?.close,
		});
		rollback.commit();
	} catch (error) {
		return rollback.rollback(error, CLI_RUNTIME_HOST_STARTUP_FAILURE);
	}
	if (intent === "print") return createPrintRuntimeHostReady(bootstrap, assembly, printOptions);
	const capabilities = await createRpcRuntimeCapabilities({
		assembly,
		backend,
		captureImBridge: supplied?.captureImBridge,
		textState: !!owned,
	});
	return {
		kind: "rpc",
		bootstrap,
		get session() {
			return assembly.session;
		},
		worker: true,
		observations: assembly.observations,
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

async function readPrintOptions(bootstrap: CodingAgentBootstrap) {
	const invocation = await prepareCodingAgentPrintInvocation({
		parsed: bootstrap.parsed,
		autoResizeImages: bootstrap.settingsManager.getImageAutoResize(),
		readStdin: readPipedStdin,
		processFiles: processCliFileArguments,
	});
	if (invocation.kind === "interactive-unsupported") {
		throw new Error("交互式终端模式已移除。请使用 --print 进行单次执行，或使用 pi-square 桌面应用。");
	}
	if (!invocation.options.messages?.length || invocation.options.messages.some((text) => !text.trim()))
		throw new Error("Managed print requires a prompt");
	return invocation.options;
}

export async function runPrintRuntimeHost(prepared: PrintRuntimeHostReady): Promise<void> {
	try {
		const options = prepared.printOptions ?? (await readPrintOptions(prepared.bootstrap));
		await runPrintMode(prepared.printSession, options, nodePrintOutput);
	} finally {
		await prepared.printSession.dispose();
	}
}

async function createPrintRuntimeHostReady(
	bootstrap: CodingAgentBootstrap,
	assembly: CliWorkerAssembly,
	printOptions?: PrintRuntimeHostReady["printOptions"],
): Promise<PrintRuntimeHostReady> {
	const rollback = new InitializationRollbackScope();
	const dismissAssemblyRollback = rollback.defer({
		id: "cli-session-assembly",
		rollback: () => assembly.dispose(),
	});
	try {
		const printSession = new CliPrintSessionAdapter(assembly);
		dismissAssemblyRollback();
		rollback.commit();
		return {
			kind: "print",
			bootstrap,
			get session() {
				return assembly.session;
			},
			worker: true,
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
function assertWorkerInvocation(options: PrepareRuntimeHostOptions, backend: "rpc" | "im") {
	const { bootstrap, durable } = options;
	const { parsed } = bootstrap;
	if (
		(durable &&
			(parsed.noTools ||
				parsed.model ||
				parsed.provider ||
				parsed.apiKey !== undefined ||
				parsed.noSkills ||
				parsed.noPromptTemplates ||
				parsed.offline)) ||
		parsed.tools ||
		parsed.allTools ||
		parsed.models ||
		(parsed.thinking !== undefined && (backend !== "im" || durable !== undefined)) ||
		parsed.noSession ||
		parsed.memoryMode ||
		parsed.memoryFile ||
		parsed.systemPrompt ||
		parsed.appendSystemPrompt ||
		parsed.extensions ||
		parsed.skills ||
		parsed.promptTemplates ||
		parsed.themes ||
		parsed.unknownFlags.size ||
		bootstrap.extensionsResult.extensions.length
	)
		throw new Error("Unsupported CLI override for a bound Durable Worker");
}
