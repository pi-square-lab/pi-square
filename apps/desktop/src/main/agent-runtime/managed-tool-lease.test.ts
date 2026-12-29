import { resolve } from "node:path";
import type { AgentPluginToolContribution, AgentPluginToolInvocation } from "@pi-square/coding-agent/plugin-runtime";
import { createMcpServerRuntimeToolSource, type McpClientHandle, type McpServerBinding } from "@pi-square/runtime-mcp";
import { expect, it, onTestFinished } from "vitest";
import { DesktopPluginAgentHandlerRegistry } from "../plugins/coding-agent-handler-registry.js";
import {
	acquireManagedToolLease,
	type ManagedToolCall,
	type ManagedToolLease,
	type ManagedToolLeaseOptions,
} from "./managed-tool-lease.js";
import { DesktopMcpResourceManager } from "./mcp-resource-manager.js";

const cwd = resolve(import.meta.dirname, "../../../../../.tmp/pi-square/dynamic");
const parameters = () => ({
	type: "object" as const,
	properties: { item: { type: "string" } },
	required: ["item"],
	additionalProperties: false,
});

async function open(options: ManagedToolLeaseOptions) {
	const lease = await acquireManagedToolLease(options);
	onTestFinished(() => lease.release());
	return lease;
}

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

function call(lease: ManagedToolLease, toolCallId: string): ManagedToolCall {
	const { name, version } = lease.tools[0];
	return {
		name,
		version,
		toolCallId,
		sessionId: "session",
		turnId: "pi:turn:1",
		signal: new AbortController().signal,
		input: { item: "book" },
	};
}

function project() {
	const handlers = new DesktopPluginAgentHandlerRegistry();
	const tool: AgentPluginToolContribution = {
		pluginId: "books",
		id: "search",
		activationId: "activation-A",
		handlerId: "private-handler",
		name: "lookup",
		description: "Search",
		parameters: parameters(),
		scope_use: ["project"],
	};
	function publish(activationId: string) {
		tool.activationId = activationId;
		handlers.register({ kind: "tool", pluginId: tool.pluginId, handlerId: tool.handlerId, activationId });
	}
	publish("activation-A");
	const requests: AgentPluginToolInvocation[] = [];
	const approvals: ManagedToolCall[] = [];
	const options: ManagedToolLeaseOptions = {
		sessionId: "session",
		turnId: "pi:turn:1",
		cwd,
		signal: new AbortController().signal,
		authorize: {
			allow: (tool) => tool.name !== "unselected",
			async approve(call) {
				approvals.push(call);
				return call.toolCallId !== "refused";
			},
		},
		plugins: {
			capturePermissions: (id) => ({
				plugin: {
					id,
					permissions: ["agent.tools.control", "agent.systemPrompt.write"],
					grantedPermissions: ["agent.tools.control", "agent.systemPrompt.write"],
				},
				release: () => true,
			}),
			source: {
				async invokeSystemPrompt() {
					throw new Error("Unexpected prompt provider");
				},
				readAgentPlugins: () => ({
					toolContributions: [
						tool,
						{ ...tool, name: "denied" },
						{ ...tool, name: "write" },
						{ ...tool, name: "unselected" },
						{ ...tool, name: "other", scope_use: ["cli"] },
						{ ...tool, name: "requires_history", context: { conversation: "messages" } },
						{ ...tool, name: "requires_card", rendersCard: true },
						{ ...tool, name: "update_goal" },
						{ ...tool, name: "exit_plan_mode" },
						{ ...tool, name: "ask_user_question" },
						{ ...tool, name: "needs", requires: ["knowledge"] },
					],
					toolPolicyContributions: [{ pluginId: "books", deny: ["denied"] }],
				}),
				readPluginIds: () => ["books"],
				handlerLeaseProvider: { bindForTurn: (config) => handlers.acquire(config) },
				async invokeTool(request) {
					requests.push(request);
					return {
						value: { text: "found" },
						effects: [{ type: "setToolEnabled", toolName: "next", enabled: true }],
					};
				},
			},
			readHandlerInvocationRejection: (...args) => handlers.readInvocationRejection(...args),
			context: () => ({
				model: { provider: "offline", id: "local", api: "test", input: ["text"], baseUrl: "private-endpoint" },
				runtime: { activeToolNames: [tool.name], availableToolNames: [tool.name], runIndex: 1 },
				conversation: { messageCount: 1, messages: [{ role: "user", text: "hidden" }] },
			}),
		},
	};
	return { options, handlers, publish, requests, approvals, tool };
}

it("插件指令不读取正文，工具变更必须匹配成功回执，旧授权失效后不可继续投影", async () => {
	const { options, handlers, approvals } = project();
	const plugins = options.plugins!;
	const provider = { pluginId: "books", id: "gate", handlerId: "gate", activationId: "activation-A" };
	handlers.register({ ...provider, kind: "system-prompt" });
	const grant = plugins.capturePermissions("books");
	const calls: string[] = [];
	const lease = await open({
		...options,
		plugins: {
			...plugins,
			allowMessages: true,
			allowEffects: true,
			capturePermissions: () => grant,
			source: {
				...plugins.source,
				readAgentPlugins: () => ({
					...plugins.source.readAgentPlugins(),
					systemPromptProviderContributions: [
						provider,
						{ ...provider, id: "history", context: { conversation: "messages" } },
						{ ...provider, id: "prompt", context: { systemPrompt: "full" } },
					],
				}),
				async invokeSystemPrompt(request) {
					calls.push(request.providerId);
					expect(request.conversation).toEqual({ messageCount: 1, messages: [] });
					expect(request.systemPrompt).toBeUndefined();
					expect(request.model).not.toHaveProperty("baseUrl");
					return [];
				},
			},
		},
	});
	const frame = lease.frame!;
	const signal = options.signal;
	expect((await frame.project([], signal)).hidden).toEqual([]);
	const receipt = { operationId: "one", name: "lookup", callId: "call" };
	const disable = { type: "setToolEnabled" as const, toolName: "lookup", enabled: false };
	expect(() => frame.stage(receipt, [{ ...disable, toolName: "other" }])).toThrow(/Unbound/);
	expect(() => frame.stage(receipt, [{ type: "requestContinuation", result: { text: "more" } }])).toThrow();
	frame.stage(receipt, [disable]);
	expect((await frame.project([], signal)).hidden).toEqual([]);
	await expect(frame.project([{ ...receipt, callId: "wrong" }], signal)).rejects.toThrow(/receipt/);
	expect((await frame.project([receipt], signal)).hidden).toEqual(["lookup"]);
	expect(await lease.invoke(call(lease, "hidden"))).toEqual({ status: "denied" });
	expect(approvals).toEqual([]);
	grant.plugin.grantedPermissions = [];
	await expect(frame.project([receipt], signal)).rejects.toThrow();
	expect(calls).toEqual(["gate"]);
});

it("插件批量开关不复活策略禁用项，带点标识彼此隔离，候选进入收据前核对指令限制", async () => {
	const { options, handlers } = project();
	const plugins = options.plugins!;
	const providers = ["books", "books.ui"].map((pluginId) => ({
		pluginId,
		id: "gate",
		handlerId: "gate",
		activationId: "activation-A",
	}));
	for (const provider of providers) handlers.register({ ...provider, kind: "system-prompt" });
	const block = (pluginId: string, priority = 850, content = "rules", id = "plugin.books.ui.note") => ({
		type: "addBlock" as const,
		block: {
			id,
			type: "plugin" as const,
			source: { kind: "plugin" as const, pluginId },
			priority,
			enabled: true,
			content,
		},
	});
	const lease = await open({
		...options,
		plugins: {
			...plugins,
			allowEffects: true,
			allowMessages: true,
			source: {
				...plugins.source,
				readPluginIds: () => providers.map((p) => p.pluginId),
				readAgentPlugins: () => ({
					...plugins.source.readAgentPlugins(),
					systemPromptProviderContributions: providers,
				}),
				async invokeSystemPrompt({ pluginId }) {
					return pluginId === "books"
						? [block(pluginId), { type: "setToolEnabled", toolName: "denied", enabled: false }]
						: [block(pluginId)];
				},
			},
		},
	});
	const frame = lease.frame!;
	const projected = await frame.project([], options.signal);
	expect(new Set(projected.blocks.map((b) => b.id)).size).toBe(2);
	expect(frame.allows("denied")).toBe(false);
	const receipt = { operationId: "first", callId: "call", name: "lookup" };
	const id = "plugin.books.other";
	for (const effect of [
		block("books", 900, "invalid", id),
		block("books", 800, "字".repeat(6000), id),
		block("books"),
	])
		expect(() => frame.stage(receipt, [effect])).toThrow(/frame/);
	frame.stage(receipt, [{ type: "setToolEnabled", toolName: "denied", enabled: true }]);
	expect(await frame.project([receipt], options.signal)).toEqual(projected);
	expect(frame.allows("denied")).toBe(false);
	const blockId = "plugin.books.ui.note";
	const change = { operationId: "second", callId: "next", name: "lookup" };
	const hide = { type: "setBlockEnabled" as const, blockId, enabled: false };
	frame.stage(change, [hide]);
	expect(await frame.project([receipt], options.signal)).toEqual(projected);
	const hidden = await frame.project([receipt, change], options.signal);
	expect(hidden.blocks).toEqual([projected.blocks.find((b) => b.owner === "books.ui")]);
	const edit = { operationId: "third", callId: "edit", name: "lookup" };
	const enable = { ...hide, enabled: true };
	expect(() => frame.stage(edit, [enable, { type: "removeBlock", blockId: "core.mode" }])).toThrow();
	expect(() => frame.stage(edit, [{ type: "updateBlock", blockId, patch: { priority: 900 } }, enable])).toThrow(
		/frame/,
	);
	expect(() => frame.stage(edit, [{ type: "updateBlock", blockId, patch: { content: "字".repeat(6000) } }])).toThrow(
		/frame/,
	);
	expect(await frame.project([receipt, change], options.signal)).toEqual(hidden);
	frame.stage(edit, [{ type: "updateBlock", blockId, patch: { content: "new", priority: 899 } }, enable]);
	const changed = await frame.project([receipt, change, edit], options.signal);
	expect(changed.blocks).toContainEqual({
		...projected.blocks.find((b) => b.owner === "books"),
		content: "new",
		priority: 899,
	});
	expect(changed.blocks).toContainEqual(hidden.blocks[0]);
	const remove = { operationId: "fourth", callId: "remove", name: "lookup" };
	frame.stage(remove, [{ type: "removeBlock", blockId }]);
	expect(await frame.project([receipt, change, edit, remove], options.signal)).toEqual(hidden);
});

it("本轮只展示明确选中的项目贡献，批准按原输入和代次调用，重载不会转交同名 handler", async () => {
	const { options, handlers, publish, requests, approvals, tool } = project();
	const lease = await open(options);
	expect(lease.tools).toMatchObject([{ name: "lookup", owner: "books", source: "plugin" }]);
	expect(JSON.stringify(lease.tools)).not.toMatch(/private-handler|activation-A|private-endpoint|hidden/);
	expect(Object.isFrozen(lease.tools[0].parameters.properties)).toBe(true);
	expect(handlers.readLeaseDiagnostics().activeLeases).toBe(1);
	await expect(lease.invoke(call(lease, "refused"))).resolves.toEqual({ status: "denied" });
	expect(requests).toEqual([]);
	const original = call(lease, "approved");
	const input = { item: "original" };
	const running = lease.invoke({ ...original, input });
	input.item = "changed";
	publish("activation-B");
	tool.parameters = {};
	await expect(running).resolves.toEqual({
		status: "succeeded",
		source: "plugin",
		result: { value: { text: "found" }, effects: [{ type: "setToolEnabled", toolName: "next", enabled: true }] },
	});
	expect(approvals.map((call) => call.input)).toEqual([{ item: "book" }, { item: "original" }]);
	expect(requests).toMatchObject([
		{
			activationId: "activation-A",
			input: { item: "original" },
			conversation: { messages: [], messageCount: 1 },
			session: { id: "session", cwd, scenario: "project" },
			trigger: { toolCallId: "approved" },
		},
	]);
	expect(requests[0].model).not.toHaveProperty("baseUrl");
	await expect(lease.invoke(original)).resolves.toEqual({ status: "unknown" });
	await lease.release();
	expect(handlers.readLeaseDiagnostics()).toEqual({ activeLeases: 0, retiredGenerations: 0 });
	const next = await open(options);
	await expect(next.invoke(original)).resolves.toEqual({ status: "denied" });
	await expect(next.invoke(call(next, "second"))).resolves.toMatchObject({ status: "succeeded" });
	expect(requests.map((request) => request.activationId)).toEqual(["activation-A", "activation-B"]);
});

it("行内卡片保留完整审批输入，只把符合原声明的业务参数交给插件", async () => {
	const { options, requests, approvals } = project();
	const lease = await open({ ...options, plugins: { ...options.plugins!, allowMessages: true } });
	expect(lease.tools.find((t) => t.name === "lookup")?.parameters).toEqual(parameters());
	const card = lease.tools.find((t) => t.name === "requires_card");
	expect(card?.parameters).toMatchObject({
		properties: { md_intro: { type: "string", maxLength: 600 } },
		required: ["item"],
	});
	if (!card) throw new Error("Missing card tool");
	const request = { ...call(lease, "card"), name: card.name, version: card.version };
	const input = { item: "book", md_intro: "**Found**" };
	await expect(lease.invoke({ ...request, input })).resolves.toMatchObject({ status: "succeeded" });
	await expect(
		lease.invoke({ ...request, toolCallId: "long", input: { ...input, md_intro: "x".repeat(601) } }),
	).resolves.toEqual({ status: "denied" });
	await expect(lease.invoke({ ...request, toolCallId: "missing", input: { md_intro: "empty" } })).resolves.toEqual({
		status: "denied",
	});
	expect(approvals.map((call) => call.input)).toEqual([input]);
	expect(requests.map((request) => request.input)).toEqual([{ item: "book" }]);
	expect(requests[0].conversation.messages).toEqual([]);
});

it("拒绝错误主体、轮次、版本、非法输入及审批期间硬撤权，重新授予不会复活旧租约", async () => {
	const { options, handlers, requests, approvals, publish } = project();
	const lease = await open(options);
	const request = call(lease, "attempt");
	for (const override of [
		{ sessionId: "elsewhere" },
		{ turnId: "pi:turn:2" },
		{ version: "other" },
		{ input: { item: 123 } },
	]) {
		await expect(lease.invoke({ ...request, ...override })).resolves.toEqual({ status: "denied" });
	}
	expect(approvals).toEqual([]);
	const running = lease.invoke(call(lease, "changed"));
	handlers.hardRevoke("books", "revoked");
	publish("activation-B");
	await expect(running).resolves.toEqual({ status: "denied" });
	expect(approvals).toHaveLength(1);
	expect(requests).toEqual([]);
});

it("关闭会话先取消提示词提供器，退出后才释放原代处理器", async () => {
	const { options, handlers } = project();
	const plugins = options.plugins!;
	const provider = { pluginId: "books", id: "gate", handlerId: "gate", activationId: "activation-A" };
	handlers.register({ ...provider, kind: "system-prompt" });
	const aborted = deferred(),
		finish = deferred();
	const lease = await open({
		...options,
		plugins: {
			...plugins,
			allowMessages: true,
			allowEffects: true,
			source: {
				...plugins.source,
				readAgentPlugins: () => ({ systemPromptProviderContributions: [provider] }),
				async invokeSystemPrompt(_, signal) {
					signal!.addEventListener("abort", aborted.resolve, { once: true });
					await finish.promise;
					return [];
				},
			},
		},
	});
	const projection = lease.frame!.project([], options.signal);
	const closing = lease.release();
	await aborted.promise;
	await new Promise<void>((resolve) => setImmediate(resolve));
	const retained = handlers.readLeaseDiagnostics().activeLeases;
	finish.resolve();
	await expect(projection).rejects.toThrow();
	await closing;
	expect(retained).toBe(1);
	expect(handlers.readLeaseDiagnostics().activeLeases).toBe(0);
});

it("派发后撤权不交付迟到效果；释放等待在途调用结算，不再接收新调用", async () => {
	const { options, handlers } = project();
	const started = deferred();
	const finish = deferred();
	const plugins = options.plugins!;
	const lease = await open({
		...options,
		plugins: {
			...plugins,
			source: {
				...plugins.source,
				async invokeTool() {
					started.resolve();
					await finish.promise;
					return { value: "late", effects: [] };
				},
			},
		},
	});
	const running = lease.invoke(call(lease, "pending"));
	await started.promise;
	handlers.hardRevoke("books", "disabled");
	const closing = lease.release();
	expect(handlers.readLeaseDiagnostics().activeLeases).toBe(1);
	finish.resolve();
	await expect(running).resolves.toEqual({ status: "unknown" });
	await closing;
	await expect(lease.invoke(call(lease, "later"))).resolves.toEqual({ status: "denied" });
	expect(handlers.readLeaseDiagnostics().activeLeases).toBe(0);
});

it("关闭不等待无响应的审批，晚到的同意也不再调用", async () => {
	const { options, requests, handlers } = project();
	const approval = deferred();
	const entered = deferred();
	const lease = await open({
		...options,
		authorize: {
			...options.authorize,
			async approve() {
				entered.resolve();
				await approval.promise;
				return true;
			},
		},
	});
	const running = lease.invoke(call(lease, "pending"));
	await entered.promise;
	await lease.release();
	approval.resolve();
	await expect(running).resolves.toEqual({ status: "denied" });
	expect(requests).toEqual([]);
	expect(handlers.readLeaseDiagnostics().activeLeases).toBe(0);
});

function server() {
	const calls: unknown[] = [];
	let generation = 1;
	let held = 0;
	const unavailable = async (): Promise<never> => {
		throw new Error("Unexpected external call");
	};
	const client: McpClientHandle = {
		getName: () => "catalog",
		getPid: () => undefined,
		isClientInitialized: () => true,
		initialize: unavailable,
		listTools: unavailable,
		listResources: unavailable,
		readResource: unavailable,
		listPrompts: unavailable,
		close: unavailable,
		async callTool(name, input, context) {
			calls.push({ name, input, session: context?.sessionId, turn: context?.turnId });
			if (context?.toolCallId === "lost") throw new Error("connection lost");
			return { content: [{ type: "text", text: "confirmed" }] };
		},
	};
	function binding(): McpServerBinding {
		const view: McpServerBinding["view"] = {
			name: "catalog",
			generation,
			status: "ready",
			resources: [],
			config: { command: "hidden-command", autoApprove: ["list"], env: { SAMPLE: "hidden-env" } },
			tools: [{ name: "list", description: "List", inputSchema: parameters() }],
		};
		return {
			view,
			client: { ...client, callTool: unavailable },
			acquireLease() {
				held++;
				return {
					view,
					client,
					async release() {
						held--;
					},
				};
			},
		};
	}
	const source = createMcpServerRuntimeToolSource({
		reloadIfChanged: async () => false,
		getReadyServerBindings: () => [binding()],
	});
	return { source, calls, replace: () => generation++, held: () => held };
}

it("插件不能占用 tool_search 或为其领取处理器", async () => {
	const { options, handlers, tool } = project();
	tool.name = "tool_search";
	const lease = await open(options);
	expect(lease.tools).toEqual([]);
	expect(handlers.readLeaseDiagnostics().activeLeases).toBe(0);
});

it("MCP 的 tool_search 在领取连接前被排除，不影响同目录的其他工具", async () => {
	const { options } = project();
	const service = server();
	const { tools } = await service.source.refresh();
	const reserved = {
		...tools[0],
		tool: {
			...tools[0].tool,
			name: "tool_search",
			bindForTurn(): never {
				throw new Error("Reserved tool bound");
			},
		},
	};
	const lease = await open({
		...options,
		plugins: undefined,
		mcp: { refresh: async () => ({ tools: [reserved, ...tools] }) },
	});
	expect(lease.tools.map((tool) => tool.name)).toEqual(["mcp_catalog_list"]);
	expect(service.held()).toBe(1);
	await lease.release();
	expect(service.held()).toBe(0);
});

it("共用原资源池和 MCP Turn 连接，autoApprove 不免审批；失联不重发，换代不派发", async () => {
	const { options, approvals } = project();
	const service = server();
	let workspaces = 0;
	const manager = new DesktopMcpResourceManager({
		createApplicationSource: async () => ({ source: { refresh: async () => ({ tools: [] }) }, async dispose() {} }),
		createWorkspaceSource: async () => {
			workspaces++;
			return {
				source: service.source,
				async dispose() {
					workspaces--;
				},
			};
		},
	});
	onTestFinished(() => manager.dispose());
	const workspace = await manager.acquire({ cwd, agentDir: cwd });
	onTestFinished(() => workspace.dispose());
	const lease = await open({ ...options, plugins: undefined, mcp: workspace.source });
	expect(lease.tools).toMatchObject([{ name: "mcp_catalog_list", source: "mcp", owner: "catalog" }]);
	expect(JSON.stringify(lease.tools)).not.toMatch(/hidden-command|hidden-env|autoApprove|fingerprint/);
	expect(service.held()).toBe(1);
	await expect(lease.invoke(call(lease, "refused"))).resolves.toEqual({ status: "denied" });
	expect(service.calls).toEqual([]);
	await expect(lease.invoke(call(lease, "ok"))).resolves.toMatchObject({
		status: "succeeded",
		source: "mcp",
		result: { content: [{ type: "text", text: "confirmed" }] },
	});
	const lost = call(lease, "lost");
	await expect(lease.invoke(lost)).resolves.toEqual({ status: "unknown" });
	await expect(lease.invoke(lost)).resolves.toEqual({ status: "unknown" });
	const pending = lease.invoke(call(lease, "changed"));
	service.replace();
	await expect(pending).resolves.toEqual({ status: "denied" });
	expect(approvals.map((call) => call.toolCallId)).toEqual(["refused", "ok", "lost", "changed"]);
	expect(service.calls).toHaveLength(2);
	expect(service.calls[0]).toEqual({ name: "list", input: { item: "book" }, session: "session", turn: "pi:turn:1" });
	await lease.release();
	expect(service.held()).toBe(0);
	expect(workspaces).toBe(1);
});

it("目录歧义时整轮拒绝，已领取的插件和 MCP 租约都能释放", async () => {
	const { options, handlers } = project();
	const service = server();
	const view = await service.source.refresh();
	await expect(
		acquireManagedToolLease({
			...options,
			mcp: { refresh: async () => ({ tools: [...view.tools, ...view.tools] }) },
		}),
	).rejects.toThrow("Ambiguous managed tool name");
	expect(handlers.readLeaseDiagnostics().activeLeases).toBe(0);
	expect(service.held()).toBe(0);
});
