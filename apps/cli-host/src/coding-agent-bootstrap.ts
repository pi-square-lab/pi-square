import { lstatSync } from "node:fs";
import { join } from "node:path";
import {
	type CodingAgentBootstrap,
	type CodingAgentBootstrapDiagnostics,
	createCodingAgentBootstrap,
} from "@pi-square/coding-agent/bootstrap";
import { ENV_SERVER_URL, getAgentDir } from "@pi-square/coding-agent/config";
import { createExtensionRuntime } from "@pi-square/coding-agent/extensions";
import { createCodingAgentAuthRuntime, createCodingAgentModelRuntime } from "@pi-square/coding-agent/host-services";
import type { SessionResourceRuntime } from "@pi-square/coding-agent/resources";
import { createSettingsRuntimeFromStorage } from "@pi-square/coding-agent/settings";
import {
	NodeScopedTextStorage,
	NodeTransactionalTextStorage,
	nodeConfigurationValueResolver,
	nodeSyncTextFileSource,
} from "@pi-square/runtime-node/host";
import chalk from "chalk";
import { assertCliStorageRoot } from "./storage-root.js";

export interface CreateCliCodingAgentBootstrapOptions extends CodingAgentBootstrapDiagnostics {
	readonly args: string[];
	readonly cwd?: string;
	readonly agentDir?: string;
}

/** Select the concrete Node state and resource implementations used by the CLI host. */
export async function createCliCodingAgentBootstrap(
	options: CreateCliCodingAgentBootstrapOptions,
): Promise<CodingAgentBootstrap> {
	const cwd = options.cwd ?? process.cwd();
	const args = confirmWorkspace(options.args, cwd);
	applyOfflineMode(args);
	const agentDir = options.agentDir ?? getAgentDir();
	if (args.some((arg) => ["--extension", "-e", "--skill", "--theme", "--prompt-template"].includes(arg.split("=")[0])))
		throw new Error("External resources are not supported by the Durable CLI");

	assertCliStorageRoot(agentDir);
	for (const file of ["settings.json", "auth.json", "models.json"]) {
		const info = lstatSync(join(agentDir, file), { throwIfNoEntry: false });
		if (info && (!info.isFile() || info.nlink !== 1)) throw new Error("Invalid CLI configuration file");
	}
	const global = new NodeScopedTextStorage({ global: join(agentDir, "settings.json") });
	const settingsManager = createSettingsRuntimeFromStorage({
		withLock(scope, operation) {
			if (scope === "global") return global.withLock(scope, operation);
			if (operation(undefined) !== undefined) throw new Error("Project settings are not writable from the CLI");
		},
	});
	const authStorage = createCodingAgentAuthRuntime(new NodeTransactionalTextStorage(join(agentDir, "auth.json")), {
		configurationValueResolver: nodeConfigurationValueResolver,
	});
	const modelRegistry = createCodingAgentModelRuntime(authStorage, {
		modelsJsonPath: join(agentDir, "models.json"),
		configFileSource: nodeSyncTextFileSource,
		configurationValueResolver: nodeConfigurationValueResolver,
	});

	const bootstrap = await createCodingAgentBootstrap({
		args,
		cwd,
		agentDir,
		settingsManager,
		authStorage,
		modelRegistry,
		serverUrlOverride: process.env[ENV_SERVER_URL],
		createResourceRuntime: cliResources,
		onSettingsError: options.onSettingsError ?? reportSettingsError,
		onExtensionError: options.onExtensionError ?? reportExtensionError,
		onArgumentWarning: options.onArgumentWarning ?? reportArgumentWarning,
	});
	// 通用解析器对未知档位只发出警告；IM 桥接不能把显式选择当作省略。
	if (bootstrap.parsed.enableHostBridge && args.includes("--thinking")) {
		if (!bootstrap.parsed.thinking || args.indexOf("--thinking") !== args.lastIndexOf("--thinking"))
			throw new Error("Invalid IM thinking level");
	}
	return bootstrap;
}

// IM 网关的 cmd.Dir 已绑定实际工作区。--cwd 只能确认这一事实，不能改变进程或会话目录。
function confirmWorkspace(args: readonly string[], cwd: string) {
	const validated: string[] = [];
	let confirmed = false;
	const selection = new Set<string>();
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--cwd" || arg.startsWith("--cwd=")) {
			const supplied = arg === "--cwd" ? args[++i] : arg.slice(6);
			if (confirmed || !supplied || supplied !== cwd || supplied !== process.cwd())
				throw new Error("--cwd must confirm the current working directory exactly once");
			confirmed = true;
		} else if (arg === "--session" || arg === "--session-dir") {
			const value = args[++i];
			if (!value?.trim() || value.startsWith("-") || selection.has(arg)) throw new Error(`Invalid ${arg} selection`);
			selection.add(arg);
			validated.push(arg, value);
		} else if (/^--(?:session(?:-dir)?|continue)=/.test(arg)) {
			throw new Error("Use --session <path>, --session-dir <dir> or --continue");
		} else if (/^--mode=(rpc|text|json)$/.test(arg)) validated.push("--mode", arg.slice(7));
		else validated.push(arg);
	}
	if (selection.has("--session") && (validated.includes("--continue") || validated.includes("-c")))
		throw new Error("Use either --session or --continue");
	return validated;
}

// noExtensions 只限制激活，包解析仍会扫描磁盘。CLI 只执行受信 Worker 已绑定的资源。
function cliResources(): SessionResourceRuntime {
	const runtime = createExtensionRuntime();
	function unavailable(): never {
		throw new Error("CLI resources are bound by the Worker");
	}
	return {
		getExtensions: () => ({ extensions: [], errors: [], runtime }),
		getSkills: () => ({ skills: [], diagnostics: [] }),
		getPrompts: () => ({ prompts: [], diagnostics: [] }),
		getThemes: () => ({ themes: [], diagnostics: [] }),
		getAgentsFiles: () => ({ agentsFiles: [] }),
		getSystemPrompt: () => undefined,
		getAppendSystemPrompt: () => [],
		getPathMetadata: () => new Map(),
		extendResources: unavailable,
		setAdditionalSkillPaths: unavailable,
		setRuntimeSkillPaths: unavailable,
		setAdditionalExtensionPaths: unavailable,
		reloadSkills: unavailable,
		reload: async () => undefined,
		refreshSkillsIfChanged: async () => false,
		refreshContextResourcesIfChanged: async () => false,
	};
}

function applyOfflineMode(args: readonly string[]): void {
	if (!args.includes("--offline")) return;
	process.env.PI_OFFLINE = "1";
	process.env.PI_SKIP_VERSION_CHECK = "1";
}

function reportSettingsError({
	scope,
	error,
}: Parameters<NonNullable<CodingAgentBootstrapDiagnostics["onSettingsError"]>>[0]): void {
	console.error(chalk.yellow(`Warning (startup, ${scope} settings): ${error.message}`));
	if (error.stack) console.error(chalk.dim(error.stack));
}

function reportExtensionError({
	path,
	error,
}: Parameters<NonNullable<CodingAgentBootstrapDiagnostics["onExtensionError"]>>[0]): void {
	console.error(chalk.red(`Failed to load extension "${path}": ${error}`));
}

function reportArgumentWarning(warning: string): void {
	console.error(chalk.yellow(`Warning: ${warning}`));
}
