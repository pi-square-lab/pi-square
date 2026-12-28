import { createManagedToolDisclosure } from "@tengen/coding-agent/model-context";
import type { RuntimeToolDefinition } from "@tengen/runtime-core/kernel";
import type { DurableReply } from "@tengen/runtime-node/durable";

export type ProjectToolCatalog = DurableReply<"tools.bind">;

/** Host 与 Worker 独立从原目录生成模型声明。真实来源、版本和执行端口不进索引。 */
export function projectToolSurface({ tools, progressive }: ProjectToolCatalog) {
	const definitions = new Map<string, RuntimeToolDefinition>();
	for (const { name, description, parameters } of tools) {
		definitions.set(name, {
			name,
			description,
			label: name,
			inputSchema: parameters,
			async execute() {
				throw new Error("Physical tool requires an operation");
			},
		});
	}
	const disclosure = progressive ? createManagedToolDisclosure(definitions, tools[0].source) : undefined;
	return { definitions, disclosure };
}

export type ProjectToolSurface = ReturnType<typeof projectToolSurface>;
