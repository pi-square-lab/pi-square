import { ToolCallDescriptionSchema } from "@pi-square/runtime-tools/coding";
import { describe, expect, it } from "vitest";
import {
	CODING_AGENT_KNOWLEDGE_PROCESSING_GUIDE,
	CODING_AGENT_KNOWLEDGE_TEXT_GUIDE,
	type CodingAgentKnowledgeRuntime,
	createKnowledgeProcessingTools,
} from "../../src/composition/index.js";
import { CODING_AGENT_KNOWLEDGE_PROCESSING_GUIDE as guide } from "../../src/features/knowledge/processing-guide.js";

const page = {
	path: "产品/计费.md",
	source: "手册",
	source_path: "手册/计费.txt",
	source_hash: "hash-1",
	tags: ["计费"],
	title: "计费",
	summary: "计费规则",
	body: "原始正文",
};

function request(input: Record<string, unknown>, signal = new AbortController().signal) {
	return { sessionId: "session", turnId: "turn", toolCallId: "call", signal, input };
}

function fixture() {
	const published: string[] = [];
	const runtime: CodingAgentKnowledgeRuntime = {
		query: { listAvailableTags: async () => [{ tag: "计费", count: 2 }], queryByTags: async () => [] },
		write: {
			async write(input) {
				published.push(input.body);
				return { action: "create", id: "page-1", path: input.path };
			},
			resolveAbsolutePath: (path) => `/wiki/${path}`,
		},
	};
	return { runtime, published, tools: createKnowledgeProcessingTools(["计费", "账户"], runtime) };
}

describe("受管知识加工工具", () => {
	it("文本指令只要求本批绝对路径和受管工具，保留普通加工指令", () => {
		expect(CODING_AGENT_KNOWLEDGE_PROCESSING_GUIDE).toBe(guide);
		expect(guide).toContain("command/bash");
		const text = CODING_AGENT_KNOWLEDGE_TEXT_GUIDE;
		expect(text).toMatch(/kb_read_source.*path.*绝对路径/);
		expect(text).toMatch(/未能产页.*不得.*假报成功/);
		expect(text).toContain('todo(action="list")');
		expect(text).toContain("kb_list_available_tags");
		expect(text).toContain("kb_write_page");
		expect(text).not.toMatch(/\b(?:read|command|bash|kb_filter_by_tags)\b/);
	});

	it("Worker 只校验三个工具的输入，不能执行任何工具", async () => {
		const worker = createKnowledgeProcessingTools([], undefined);
		const { tools } = fixture();
		const inputs = new Map<string, Record<string, unknown>>([
			["todo", { action: "list" }],
			["kb_write_page", page],
			["kb_list_available_tags", {}],
		]);
		expect([...worker.keys()]).toEqual([...inputs.keys()]);
		for (const [name, input] of inputs) {
			const tool = worker.get(name)!;
			expect(tool.inputSchema).toEqual(tools.get(name)!.inputSchema);
			expect(tool.inputSchema).toMatchObject({ properties: { description: ToolCallDescriptionSchema } });
			expect(tool.validateInput!(input)).toEqual(input);
			await expect(tool.execute(request(input))).rejects.toThrow(/unavailable/i);
		}
	});

	it("Host 按原锁定顺序处理文件、复用标签并通过写页端口发布，各批进度隔离", async () => {
		const { tools, runtime, published } = fixture();
		const todo = (input: Record<string, unknown>) => tools.get("todo")!.execute(request(input));
		expect((await todo({ action: "list" })).content[0]).toMatchObject({
			text: expect.stringContaining("[ ] #1 计费"),
		});
		expect((await todo({ action: "clear" })).content[0]).toMatchObject({
			text: expect.stringContaining("locked by scene"),
		});
		expect((await todo({ action: "update", id: 2, status: "done" })).content[0]).toMatchObject({
			text: expect.stringContaining("REJECTED"),
		});
		await todo({ action: "update", id: 1, status: "in_progress" });
		expect((await tools.get("kb_list_available_tags")!.execute(request({}))).details).toEqual({
			tags: [{ tag: "计费", count: 2 }],
		});
		const result = await tools.get("kb_write_page")!.execute(request(page));
		expect(result.details).toMatchObject({ action: "create", id: "page-1", absolutePath: "/wiki/产品/计费.md" });
		expect(published).toEqual([page.body]);
		expect((await todo({ action: "update", id: 1, status: "done" })).content[0]).toMatchObject({
			text: expect.stringContaining("Progress: 1/2"),
		});
		const next = createKnowledgeProcessingTools(["计费"], runtime).get("todo")!;
		expect((await next.execute(request({ action: "list" }))).content[0]).toMatchObject({
			text: expect.stringContaining("Progress: 0/1"),
		});
	});

	it("原始参数不做隐式转换，直接执行也拒绝格式错误、额外字段与已取消的操作", async () => {
		const { tools, published } = fixture();
		const cases: [string, Record<string, unknown>][] = [
			["todo", { action: "update", id: "1", status: "done" }],
			["kb_list_available_tags", { description: "x".repeat(101) }],
			["kb_write_page", { ...page, id: 123 }],
			["kb_write_page", { ...page, tags: Array(6).fill("计费") }],
			["kb_write_page", { ...page, extra: true }],
		];
		for (const [name, input] of cases) {
			const tool = tools.get(name)!;
			expect(() => tool.validateInput!(input)).toThrow(/invalid/i);
			await expect(tool.execute(request(input))).rejects.toThrow(/invalid/i);
		}
		await expect(tools.get("kb_write_page")!.execute(request(page, AbortSignal.abort()))).rejects.toMatchObject({
			name: "AbortError",
		});
		expect(published).toEqual([]);
	});
});
