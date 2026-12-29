import { createHash } from "node:crypto";
import { type Context, Type } from "@pi-square/ai";
import { expect, it } from "vitest";
import {
	type ProjectToolCatalog,
	pluginInvocationWindow,
	pluginOperationWindow,
	projectToolSurface,
} from "../src/durable/project-tool-surface.js";
import { assertTextContext, textModel, type textScope } from "../src/durable/text-binding.js";

it("内置图像与设计导出可用完原执行额度，Worker 另计审批和收据时间", () => {
	const exportBudget = 900_000;
	const approvalBudget = 120_000;
	expect(pluginInvocationWindow).toBeGreaterThan(exportBudget);
	expect(pluginOperationWindow).toBeGreaterThan(approvalBudget + pluginInvocationWindow);
	expect(pluginOperationWindow).toBeLessThan(30 * 60_000);
});

const mode = "Approved mode";
const scope = { cwd: import.meta.dirname, agentId: "agent", subject: "test", revision: "revision", family: "project" };
const binding: ReturnType<typeof textScope> = {
	scope,
	directory: scope.cwd,
	model: textModel("local", "test", 32000, 256),
	readTargets: [],
	createTargets: [],
	batchDigest: undefined,
	instructionDigest: createHash("sha256").update(mode).digest("hex"),
	dynamic: "plugin",
	families: [scope.family],
	resolveScope: () => scope,
};
const catalog: ProjectToolCatalog = {
	progressive: true,
	tools: ["lookup", "other"].map((name, index) => ({
		name,
		description: "Find an item.",
		parameters: { type: "object", properties: { query: { type: "string" } } },
		source: "plugin",
		owner: "private-owner",
		version: String(index).repeat(64),
	})),
};

it("未搜索的声明不能发给模型，历史记录和别的轮次不构成搜索证明", () => {
	const surface = projectToolSurface(catalog);
	const projection = surface.disclosure!.project();
	const { name, description, inputSchema } = projection.search!;
	const search = { name, description, parameters: Type.Unsafe(inputSchema) };
	const lookup = {
		name: "lookup",
		description: "Find an item.",
		parameters: Type.Unsafe(catalog.tools[0].parameters),
	};
	const first: Context = {
		systemPrompt: `${mode}\n\n${projection.instructions}`,
		tools: [search],
		messages: [{ role: "user", content: "select:lookup", timestamp: 1 }],
	};
	const next = { ...first, tools: [search, lookup] };
	const check = (context: Context, hidden: string[] = []) =>
		assertTextContext(context, binding, undefined, surface, scope.family, undefined, undefined, {
			hidden,
			blocks: [],
		});
	check(first);
	expect(first.systemPrompt).not.toContain("private-owner");
	expect(() => check(next)).toThrow();
	expect(() => check({ ...first, systemPrompt: `${first.systemPrompt} extra` })).toThrow();
	expect(() => check({ ...first, tools: [{ ...search, description: "changed" }] })).toThrow();
	expect(() => check(first, ["other"])).toThrow();
	projection.observeSearch({ query: "lookup", max_results: "1" });
	expect(() => check(next)).toThrow();
	projection.observeSearch({ query: "lookup", max_results: 1 });
	expect(projection.listed.has(lookup.name)).toBe(false);
	check(next);
	expect(() => check({ ...next, tools: [search, { ...lookup, parameters: Type.Object({}) }] })).toThrow();
	expect(() => assertTextContext(next, binding, undefined, projectToolSurface(catalog))).toThrow();
	check({ ...first, systemPrompt: mode, tools: [] });
});
