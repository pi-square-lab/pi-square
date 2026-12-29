import type { ModelCallFrameComposer, RuntimeToolDefinition } from "@pi-square/runtime-core/kernel";
import { Value } from "@sinclair/typebox/value";
import { partitionToolSurface } from "../../tool-policy/disclosure/partition.js";
import { resolveSkillActivation, type SkillActivationInput } from "../../tool-policy/disclosure/skill-activation.js";
import { compareIndexOrder, renderToolIndex } from "../../tool-policy/disclosure/tool-index.js";
import { TOOL_SEARCH_TOOL_NAME } from "../../tool-policy/disclosure/tool-search-name.js";
import { ToolActivationSequence } from "./activation-ledger.js";
import { createToolSearchTool, resolveToolSearch, toolSearchSchema } from "./tool-search-tool.js";
import { createUnlistedToolStub } from "./unlisted-tool-stub.js";

const builtin = () => ({ kind: "builtin" as const });

/** Only the supplied built-ins are candidates. A mention is not a grant. */
export function selectSkillTools(
	skill: SkillActivationInput["skill"],
	body: string,
	names: readonly string[],
): string[] {
	const catalog = names.map((name) => ({ name, origin: builtin() })).sort(compareIndexOrder);
	return [...resolveSkillActivation({ skill, body, catalog })];
}

/** The catalog and index are fixed for this lease. Each compose publishes a new membership snapshot. */
export function createTurnToolDisclosure(
	eligible: ReadonlyMap<string, RuntimeToolDefinition>,
	initial: readonly string[] = [],
) {
	const catalog = new Map(eligible);
	const signatures = new Map(
		[...catalog].map(([name, tool]) => {
			if (name !== tool.name) throw new Error("Invalid deferred tool name");
			return [name, JSON.stringify([tool.description, tool.inputSchema])];
		}),
	);
	const { ledger, partition } = turnPartition(builtin);
	const { listed, index } = partition(catalog);
	const search = listed.get(TOOL_SEARCH_TOOL_NAME);
	if (
		!search ||
		catalog.has(TOOL_SEARCH_TOOL_NAME) ||
		initial.some((name) => !index.some((entry) => entry.name === name))
	)
		throw new Error("Invalid deferred tool catalog");
	ledger.append(initial);
	const instructions = renderToolIndex(index);
	const composer: ModelCallFrameComposer = {
		async compose({ frame }) {
			if (frame.tools.size !== catalog.size || frame.unlistedTools?.size) throw new Error("Changed tool catalog");
			for (const [name, tool] of frame.tools) {
				if (
					name !== tool.name ||
					catalog.get(name)?.execute !== tool.execute ||
					signatures.get(name) !== JSON.stringify([tool.description, tool.inputSchema])
				)
					throw new Error("Changed tool binding");
			}
			const { listed } = partition(frame.tools);
			// Physical operations are blocked until listed. Never substitute a stub for the Host operation.
			return { ...frame, tools: listed };
		},
	};
	return { instructions, composer, search };
}

/** A managed turn can narrow its fixed catalog, never load a tool hidden by the current plugin frame. */
export function createManagedToolDisclosure(
	eligible: ReadonlyMap<string, RuntimeToolDefinition>,
	source: "plugin" | "mcp",
) {
	const catalog = new Map(eligible);
	if (!catalog.size || catalog.has(TOOL_SEARCH_TOOL_NAME)) throw new Error("Invalid managed tool catalog");
	const { ledger, partition } = turnPartition(() => ({ kind: "managed", source }));
	function project(hidden: readonly string[] = []) {
		const visible = new Map(catalog);
		for (const name of hidden) if (!visible.delete(name)) throw new Error("Unknown hidden tool");
		const { listed, index } = partition(visible);
		return {
			instructions: renderToolIndex(index),
			listed,
			search: listed.get(TOOL_SEARCH_TOOL_NAME),
			// Host 仅复算可见上限，不执行工具，也不从 Worker 历史或结果文字中恢复权限。
			observeSearch(input: unknown) {
				if (!Value.Check(toolSearchSchema, input)) return;
				ledger.append(resolveToolSearch(index, input).matches.map((entry) => entry.name));
			},
		};
	}
	const search = project().search;
	if (!search) throw new Error("Missing managed tool search");
	return { project, search };
}

function turnPartition(originOf: Parameters<typeof partitionToolSurface>[0]["originOf"]) {
	const ledger = new ToolActivationSequence();
	function partition(tools: ReadonlyMap<string, RuntimeToolDefinition>) {
		return partitionToolSurface({
			mode: "progressive",
			eligible: tools,
			originOf,
			ledger,
			createToolSearch: (index) =>
				createToolSearchTool({
					index,
					lifetime: "turn",
					isKnownTool: (name) => tools.has(name),
					activate: (names) => ledger.append(names),
				}),
			createStub: (tool) => createUnlistedToolStub(tool, (name) => ledger.append([name])),
		});
	}
	return { ledger, partition };
}
