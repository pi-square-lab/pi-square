import type { RuntimeToolDefinition } from "@pi-square/runtime-core/kernel";
import { type Static, Type } from "@sinclair/typebox";
import type { ToolIndexEntry, ToolOrigin } from "../../tool-policy/disclosure/contracts.js";
import { TOOL_SEARCH_TOOL_NAME } from "../../tool-policy/disclosure/tool-search-name.js";
import { parseToolSearchQuery, scoreToolIndex } from "../../tool-policy/disclosure/tool-search-scoring.js";
import { CODING_AGENT_MODEL_TOOL_ORDER } from "../../tool-policy/model-tool-order.js";

export const toolSearchSchema = Type.Object({
	description: Type.Optional(
		Type.String({
			description: "Brief user-facing reason for this tool call (max 100 chars).",
			maxLength: 100,
		}),
	),
	query: Type.String({
		description:
			'Either "select:name_a,name_b" for exact names from the "Deferred tools" list, or space-separated keywords matched against tool names, descriptions, and plugin or MCP server names.',
	}),
	max_results: Type.Optional(
		Type.Number({ description: "Maximum number of tools a keyword query loads (default 5, max 10)." }),
	),
});

export type ToolSearchInput = Static<typeof toolSearchSchema>;

export interface ToolSearchDetails {
	readonly query: string;
	readonly activated: readonly { readonly name: string; readonly summary: string; readonly origin: ToolOrigin }[];
	readonly alreadyActive: readonly string[];
	/** Selected names the Session knows that a gate hides right now; they are loaded and appear once it opens. */
	readonly hidden: readonly string[];
	readonly totalDeferred: number;
}

function searchDescription(lifetime: "session" | "turn") {
	return `Load tools from the "Deferred tools" list in the system prompt so they become callable starting with your next step in this turn; they stay loaded for the rest of the ${lifetime}.

- Prefer "select:name_a,name_b" with names from the list; keywords load the best matches.
- Load everything a task needs in one call. If nothing matches, retry once with broader words from the list, then stop; never guess tool names.`;
}

export const TOOL_SEARCH_DESCRIPTION = searchDescription("session");

/** The loader for deferred tools; it searches only the index it was built with. */
export function createToolSearchTool(options: {
	readonly index: readonly ToolIndexEntry[];
	readonly lifetime?: "turn";
	readonly activate: (toolNames: readonly string[], query: string) => readonly string[];
	/** Deferred tools the Session knows, including ones a plugin gate keeps out of this index. */
	readonly isKnownTool: (name: string) => boolean;
}): RuntimeToolDefinition<ToolSearchInput> {
	return {
		name: TOOL_SEARCH_TOOL_NAME,
		label: "Tool Search",
		description: options.lifetime ? searchDescription(options.lifetime) : TOOL_SEARCH_DESCRIPTION,
		inputSchema: toolSearchSchema,
		modelOrder: CODING_AGENT_MODEL_TOOL_ORDER.toolSearch,
		async execute(request) {
			const input = request.input;
			const { matches, notIndexed } = resolveToolSearch(options.index, input);
			// A gated tool is real, only switched off here; loading it now lists it the moment the gate opens.
			const hidden = notIndexed.filter((name) => options.isKnownTool(name));
			const unknown = notIndexed.filter((name) => !hidden.includes(name));
			if (hidden.length > 0) options.activate(hidden, input.query);
			const added = new Set(
				options.activate(
					matches.map(({ name }) => name),
					input.query,
				),
			);
			const activated = matches
				.filter(({ name }) => added.has(name))
				.map(({ name, summary, origin }) => ({ name, summary, origin }));
			const alreadyActive = matches.filter(({ name }) => !added.has(name)).map(({ name }) => name);
			const lines: string[] = [];
			if (activated.length > 0) {
				lines.push(`Loaded ${activated.length} tool(s), callable from your next step:`);
				for (const tool of activated) lines.push(`- ${tool.name}: ${tool.summary}`);
			}
			if (alreadyActive.length > 0) lines.push(`Already loaded: ${alreadyActive.join(", ")}`);
			if (hidden.length > 0) {
				lines.push(
					`Loaded, but switched off in the current context; they join your tools once their plugin switches them on, so do not search for them again: ${hidden.join(", ")}`,
				);
			}
			if (unknown.length > 0) lines.push(`Not in the deferred list: ${unknown.join(", ")}`);
			if (matches.length === 0 && notIndexed.length === 0) {
				lines.push(
					`No deferred tool matched "${input.query}" (${options.index.length} listed). ` +
						'Use names from the "Deferred tools" list, e.g. select:<name>.',
				);
			}
			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: {
					query: input.query,
					activated,
					alreadyActive,
					hidden,
					totalDeferred: options.index.length,
				} satisfies ToolSearchDetails,
			};
		},
	};
}

export function resolveToolSearch(index: readonly ToolIndexEntry[], input: ToolSearchInput) {
	const query = parseToolSearchQuery(input.query);
	if (query.kind === "keywords")
		return {
			matches: scoreToolIndex(query.terms, index).slice(0, clampMaxResults(input.max_results)),
			notIndexed: [] as string[],
		};
	const entries = new Map(index.map((entry) => [entry.name, entry]));
	return {
		matches: query.names.flatMap((name) => entries.get(name) ?? []),
		notIndexed: query.names.filter((name) => !entries.has(name)),
	};
}

function clampMaxResults(value: number | undefined): number {
	return Math.min(Math.max(1, Math.floor(value ?? 5)), 10);
}
