import { createManagedToolDisclosure } from "@pi-square/coding-agent/model-context";
import type { RuntimeToolDefinition } from "@pi-square/runtime-core/kernel";
import type { DurableReply } from "@pi-square/runtime-node/durable";

export type ProjectToolCatalog = DurableReply<"tools.bind">;

// 内置设计导出最长 15 分钟，图像作业 5 分钟。传输只包住原执行时限，不能抢先判为未决。
export const pluginInvocationWindow = 16 * 60_000;
export const pluginOperationWindow = 120_000 + pluginInvocationWindow + 30_000;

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
