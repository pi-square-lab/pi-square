import type { CodingAgentBootstrap } from "@pi-square/coding-agent/bootstrap";
import { VERSION } from "@pi-square/coding-agent/config";
import { printAgentHelp } from "./agent-help.js";
import { listModels } from "./model-list-output.js";

export interface CodingAgentCliControlOptions {
	readonly createBootstrap?: (args: string[]) => Promise<CodingAgentBootstrap>;
}

/** Route process-level CLI commands that do not create an Agent Session. */
export async function runCodingAgentCliControl(
	args: string[],
	options: CodingAgentCliControlOptions = {},
): Promise<boolean> {
	applyOfflineMode(args);
	if (args.includes("--export") || ["list", "install", "update", "remove"].includes(args[0]))
		throw new Error("External packages and legacy session export are unavailable in the Durable CLI");
	if (args.includes("--version") || args.includes("-v")) {
		console.log(VERSION);
		process.exit(0);
	}
	if (args.includes("--help") || args.includes("-h")) {
		printAgentHelp();
		process.exit(0);
	}
	if (!args.includes("--list-models")) return false;
	if (!options.createBootstrap) {
		throw new Error("CLI control requires a host-provided Coding Agent bootstrap factory");
	}
	const { parsed, modelRegistry } = await options.createBootstrap(args);
	if (parsed.listModels !== undefined) {
		const searchPattern = typeof parsed.listModels === "string" ? parsed.listModels : undefined;
		await listModels(modelRegistry, searchPattern);
		process.exit(0);
	}
	return false;
}

function applyOfflineMode(args: readonly string[]): void {
	if (!args.includes("--offline") && !isTruthyEnvFlag(process.env.PI_OFFLINE)) return;
	process.env.PI_OFFLINE = "1";
	process.env.PI_SKIP_VERSION_CHECK = "1";
}

function isTruthyEnvFlag(value: string | undefined): boolean {
	if (!value) return false;
	return value === "1" || value.toLowerCase() === "true" || value.toLowerCase() === "yes";
}
