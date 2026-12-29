import type { RuntimeToolDefinition } from "@pi-square/runtime-core/kernel";
import { TypeGuard } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import {
	type CodingAgentKnowledgeRuntime,
	createCodingAgentKnowledgeListTagsToolRegistration,
	createCodingAgentKnowledgeWritePageTool,
} from "../features/knowledge/index.js";
import { createTodoTool, TodoState } from "../features/todo/index.js";

function unavailable(): never {
	throw new Error("Knowledge processing runtime unavailable");
}

/** 每个批次独享锁定清单；Worker 与 Host 使用同一声明，只有持有运行时的 Host 可执行。 */
export function createKnowledgeProcessingTools(
	todoItems: readonly string[],
	runtime: CodingAgentKnowledgeRuntime | undefined,
): ReadonlyMap<string, RuntimeToolDefinition> {
	const state = new TodoState();
	state.createMany([...todoItems]);
	state.lock("scene");
	const tools = new Map<string, RuntimeToolDefinition>();
	function add(tool: RuntimeToolDefinition) {
		if (!TypeGuard.IsObject(tool.inputSchema)) throw new Error(`Invalid ${tool.name} schema`);
		const inputSchema = { ...tool.inputSchema, additionalProperties: false };
		function validateInput(input: Record<string, unknown>) {
			if (!Value.Check(inputSchema, input)) throw new Error(`Invalid ${tool.name} arguments`);
			return input;
		}
		tools.set(tool.name, {
			...tool,
			inputSchema,
			validateInput,
			async execute(request) {
				if (!runtime) unavailable();
				request.signal.throwIfAborted();
				return tool.execute({ ...request, input: validateInput(request.input) });
			},
		});
	}
	add(createTodoTool({ getTodoStore: () => state }));
	add(
		createCodingAgentKnowledgeWritePageTool({
			operations: runtime?.write ?? { write: unavailable, resolveAbsolutePath: unavailable },
		}),
	);
	add(
		createCodingAgentKnowledgeListTagsToolRegistration({
			operations: runtime?.query ?? { listAvailableTags: unavailable, queryByTags: unavailable },
		}).tool,
	);
	return tools;
}
