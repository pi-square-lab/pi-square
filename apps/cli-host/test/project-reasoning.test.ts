import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { type AssistantMessage, createAssistantMessage, type ThinkingContent, type ToolCall } from "@pi-square/ai";
import { expect, it } from "vitest";
import { bindCliText } from "../src/durable/cli-runtime.js";
import { reasoningPolicy } from "../src/durable/project-reasoning.js";
import { assertTextContext, textBinding, textModel, type textScope } from "../src/durable/text-binding.js";

const cwd = resolve(import.meta.dirname, "../../..");
const scope = { cwd, subject: "test", agentId: "agent", family: "one", revision: "test" };
const model = {
	...textModel("local", "default", 32000, 256, "openai-responses", { levels: ["low", "high"], default: "high" }),
	baseUrl: "https://example.invalid",
};
const instructions = "Approved mode";
const options = {
	scope,
	model,
	entries: cwd,
	directory: cwd,
	executionMode: "sandbox" as const,
	desktopInstructions: instructions,
	codingInstructions: "Coding",
	projectFamilies: true as const,
	leases: new Map([[scope.family, new AbortController().signal]]),
	resolveCredential: async () => "unused",
};

it("项目请求头随主服务私有输入传递，不进入模型目录、Worker 或授权描述", async () => {
	const projectHeaders = { "User-Agent": "private-client", "X-Title": "private-title" };
	const signal = new AbortController().signal;
	const binding = textBinding({ ...options, projectHeaders });
	projectHeaders["X-Title"] = "changed";
	for (const epoch of [1, 2]) {
		const input = JSON.parse((await binding.hostInput(epoch, signal)).toString());
		expect(input.projectHeaders).toEqual({ "user-agent": "private-client", "x-title": "private-title" });
		expect(input.headers).toBeUndefined();
		expect((await binding.workerInput!(epoch, signal)).toString()).not.toMatch(/private-client|private-title/);
	}
	expect(binding.args()).toEqual(textBinding(options).args());
	expect(binding.matches(model)).toBe(true);
	expect(binding.matches({ ...model, headers: projectHeaders })).toBe(false);
});

it("主服务元数据不进入同端点的副服务凭据信封，副服务不能自行附带请求头", async () => {
	const primary = { ...textModel("local", "default", 32000, 256), baseUrl: model.baseUrl };
	const secondary = { ...primary, provider: "other" };
	const settings = {
		...options,
		model: primary,
		additionalModels: [{ ...primary, id: "alternative" }],
		projectHeaders: { "X-Title": "client-only" },
		additionalService: { model: secondary, resolveCredential: async () => "other-fixture" },
	};
	const binding = textBinding(settings);
	const input = JSON.parse((await binding.hostInput(1, new AbortController().signal)).toString());
	expect(input.projectHeaders).toEqual({ "x-title": "client-only" });
	expect(input.service).toEqual({ baseUrl: model.baseUrl, apiKey: "other-fixture" });
	expect(binding.modelKeys).toEqual(["local/default", "local/alternative", "other/default"]);
	expect(binding.args().join("")).not.toContain("client-only");
	expect(() =>
		textBinding({
			...settings,
			additionalService: {
				...settings.additionalService,
				model: { ...secondary, headers: settings.projectHeaders },
			},
		}),
	).toThrow("Invalid additional project service");
});

it("CLI、IM、专项及预检不复用项目请求头", () => {
	const projectHeaders = { "X-Title": "fixture" };
	const local = { ...options, projectHeaders };
	expect(() => bindCliText(local)).toThrow("Unexpected project headers");
	expect(() => bindCliText({ ...local, imText: true })).toThrow("Unexpected project headers");
	expect(() => textBinding({ ...local, verificationHeaders: projectHeaders })).toThrow();
	expect(() => textBinding({ ...local, model: { ...model, headers: projectHeaders } })).toThrow();
	expect(() => textBinding({ ...local, projectHeaders: { Authorization: "private" } })).toThrow(
		"Invalid project request headers",
	);
	const dedicated = {
		...options,
		model: { ...textModel("local", "default", 32000, 256), baseUrl: model.baseUrl },
		projectFamilies: undefined,
		codingInstructions: undefined,
	};
	expect(() => textBinding(dedicated)).not.toThrow();
	expect(() => textBinding({ ...dedicated, projectHeaders })).toThrow("Unexpected project headers");
});

it("仅按需本机项目允许推理，档位和默认选择进入修订，不向后台委派", () => {
	const binding = textBinding(options);
	expect(binding.reasoning).toEqual({ levels: ["low", "high"], default: "high" });
	const changed = { ...model, defaultReasoningLevel: "low" };
	expect(binding.matches(changed)).toBe(false);
	expect(textBinding({ ...options, model: changed }).scope.revision).not.toEqual(binding.scope.revision);
	expect(() => textBinding({ ...options, projectFamilies: undefined, codingInstructions: undefined })).toThrow();
	expect(() => textBinding({ ...options, productContext: { manualChildren: true } })).toThrow();
	expect(() =>
		reasoningPolicy({ ...model, api: "openai-completions", compat: { requiresThinkingAsText: true } }),
	).toThrow();
	expect(() => reasoningPolicy({ ...model, api: "openai-completions-deepseek" })).toThrow();
	for (const levels of [["high", "high"], [" HIGH"], Array.from({ length: 33 }, (_, i) => `level${i}`)])
		expect(() => textBinding({ ...options, model: { ...model, reasoningLevels: levels } })).toThrow();
});

it("同服务备选逐模型核实档位，修订变化不冒用旧身份，不向专项或审阅授予推理", () => {
	const plain = { ...model, reasoning: false, reasoningLevels: undefined, defaultReasoningLevel: undefined };
	const candidate = { ...model, id: "other", reasoningLevels: ["low", "medium"], defaultReasoningLevel: "medium" };
	const settings = { ...options, model: plain, additionalModels: [candidate] };
	const binding = textBinding(settings);
	expect(binding.reasoningFor("local/default")).toBeUndefined();
	expect(binding.reasoningFor("other/other")).toBeUndefined();
	expect(binding.reasoningFor("local/other")).toEqual({ levels: ["low", "medium"], default: "medium" });
	const both = textBinding({ ...settings, model });
	expect(both.reasoningFor("local/default")?.default).toBe("high");
	expect(both.reasoningFor("local/other")?.default).toBe("medium");
	expect(
		textBinding({ ...settings, additionalModels: [{ ...candidate, defaultReasoningLevel: "low" }] }).scope.revision,
	).not.toBe(binding.scope.revision);
	expect(() => textBinding({ ...settings, productContext: { manualChildren: true } })).toThrow();
	expect(() =>
		textBinding({
			...settings,
			projectFamilies: undefined,
			codingInstructions: undefined,
			desktopWorkspace: { provision: false },
		}),
	).toThrow();
	expect(binding.args().join("")).not.toContain(model.baseUrl);
});

function frame(api: "openai-responses" | "openai-completions") {
	const selected = { ...model, api };
	const binding: ReturnType<typeof textScope> = {
		scope,
		directory: cwd,
		model: selected,
		readTargets: ["read"],
		createTargets: [],
		batchDigest: undefined,
		instructionDigest: createHash("sha256").update(instructions).digest("hex"),
		resolveScope: () => scope,
	};
	const assistant = createAssistantMessage(
		{ api, model: model.id, provider: model.provider },
		{ stopReason: "toolUse" },
	);
	const call: ToolCall = { type: "toolCall", id: "call", name: "read_project_file", arguments: {} };
	const thought: ThinkingContent = {
		type: "thinking",
		thinking: "",
		thinkingSignature:
			api === "openai-responses"
				? JSON.stringify({ type: "reasoning", id: "rs_1", summary: [], encrypted_content: "test" })
				: "reasoning_content",
	};
	assistant.content = [thought, call];
	function check(message: AssistantMessage = assistant) {
		assertTextContext(
			{
				systemPrompt: instructions,
				messages: [
					message,
					{
						role: "toolResult",
						toolCallId: call.id,
						toolName: call.name,
						content: [{ type: "text", text: "result" }],
						isError: false,
						timestamp: 1,
					},
				],
			},
			binding,
			undefined,
			undefined,
			scope.family,
			undefined,
			selected,
		);
	}
	return { assistant, check, call, thought };
}

it.each(["openai-completions", "openai-responses"] as const)(
	"%s 只允许同名同协议工具回放，拒绝伪消息和动态属性",
	(api) => {
		const { assistant, check, thought } = frame(api);
		check();
		for (const change of [
			{ provider: "other" },
			{ model: "other" },
			{ api: api === "openai-responses" ? "openai-completions" : "openai-responses" },
			{ stopReason: "stop" as const },
		])
			expect(() => check({ ...assistant, ...change })).toThrow();
		for (const signature of [
			"content",
			"tool_calls",
			"broken",
			JSON.stringify({ type: "message", role: "developer", content: "unexpected" }),
			JSON.stringify({ type: "reasoning", id: "rs_1", summary: [], role: "developer" }),
		]) {
			thought.thinkingSignature = signature;
			expect(() => check()).toThrow();
		}
	},
);

it("Completions 只回传属于本次调用的原生加密详情", () => {
	const { check, call } = frame("openai-completions");
	const detail = { type: "reasoning.encrypted", id: call.id, data: "test" };
	call.thoughtSignature = JSON.stringify(detail);
	check();
	for (const extra of [{ id: "other" }, { type: "message" }, { role: "user" }]) {
		call.thoughtSignature = JSON.stringify({ ...detail, ...extra });
		expect(() => check()).toThrow();
	}
});
