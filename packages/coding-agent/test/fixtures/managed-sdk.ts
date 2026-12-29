import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { type Context, createAssistantMessage, createAssistantMessageEventStream, Type } from "@pi-square/ai";
import { RuntimeAgentRuntime } from "@pi-square/runtime-core";
import {
	createDurableProductRuntime,
	durableFamilyPath,
	listBoundDurableSessions,
} from "@pi-square/runtime-pi-durable";
import { expect, onTestFinished } from "vitest";
import { publishCodingAgentExecutionRuntimeDefinition } from "../../src/composition/index.js";
import type { CreateCodingAgentProductSessionOptions } from "../../src/public-api/host-services.js";
import { createCodingAgentSession } from "../../src/public-api/sdk.js";
import { model } from "../durable-backend/isolated-host.js";
import { textEnvironment } from "../durable-backend/text-environment.js";

export async function managedSdk(lookup = false, contextGrant?: AbortSignal) {
	const cwd = await mkdtemp(join(import.meta.dirname, ".pi-square-product-sdk-"));
	onTestFinished(() => rm(cwd, { recursive: true, force: true }));
	const root = join(cwd, "sessions");
	const runtime = new RuntimeAgentRuntime();
	onTestFinished(() => runtime.close());
	publishCodingAgentExecutionRuntimeDefinition(runtime);
	const frames: Context[] = [];
	const actions: unknown[] = [];
	const grants = new Set<string>();
	const binding = { cwd, agentId: "coding-agent", revision: contextGrant ? "sdk-context-v1" : "sdk-v1" };
	let next = 1;
	const directory: CreateCodingAgentProductSessionOptions["directory"] = {
		createSessionId() {
			const id = `sdk-${next++}`;
			grants.add(id);
			return id;
		},
		resolveSessionId(dir, path) {
			return [...grants].find((id) => durableFamilyPath(dir, id) === path);
		},
		resolveSessionPath: durableFamilyPath,
		catalog: {
			ownsSession: async (path) => !!directory.resolveSessionId(root, path),
			listSessions: async () =>
				(await listBoundDurableSessions(root, binding)).filter((item) => item.bound && grants.has(item.id)),
			listProjects: async () => [],
			async renameSession() {
				throw new Error("Read-only catalog");
			},
			async deleteSessionArtifacts() {
				throw new Error("Read-only catalog");
			},
		},
	};
	let notify!: (signal: AbortSignal) => void;
	const waiting = new Promise<AbortSignal>((resolve) => {
		notify = resolve;
	});
	let pause = false;
	let fail = false;
	function options(path?: string, revision = binding.revision): CreateCodingAgentProductSessionOptions {
		const product = createDurableProductRuntime({
			...(contextGrant && { contextDelivery: { signal: contextGrant } }),
			directory: root,
			revision,
			stream(actual, context, request) {
				frames.push(context);
				const output = createAssistantMessageEventStream();
				const message = createAssistantMessage({ api: actual.api, provider: actual.provider, model: actual.id });
				if (fail) {
					message.stopReason = "error";
					message.errorMessage = "401 unauthorized";
					output.push({ type: "error", reason: "error", error: message });
				} else if (pause && request?.signal) {
					notify(request.signal);
					request.signal.addEventListener(
						"abort",
						() => {
							message.stopReason = "aborted";
							output.push({ type: "error", reason: "aborted", error: message });
						},
						{ once: true },
					);
				} else if (lookup && frames.length === 1) {
					message.stopReason = "toolUse";
					message.content.push({ type: "toolCall", id: "lookup-1", name: "lookup", arguments: { item: "book" } });
					output.push({ type: "done", reason: "toolUse", message });
				} else {
					message.content.push({ type: "text", text: `answer-${frames.length}` });
					output.push({ type: "done", reason: "stop", message });
				}
				return output;
			},
		});
		return {
			storage: path
				? { kind: "file-resume", conversationDir: root, sessionPath: path }
				: { kind: "file-create", conversationDir: root },
			product,
			directory,
			composition: {
				cwd,
				agentDir: cwd,
				agentRuntime: { runtime },
				initialModel: model,
				initialThinkingLevel: "off",
				modelRegistry: {
					refresh() {},
					getAvailable: () => [model],
					find: (provider, id) => (provider === model.provider && id === model.id ? model : undefined),
					getApiKey: async () => "offline",
					setServerToken() {},
					loadRemoteModels: async () => undefined,
				},
				hookConfigLayers: [],
				toolDisclosure: "full",
				createPluginRuntime: !lookup
					? undefined
					: () => ({
							readAgentPlugins: () => ({
								toolContributions: [
									{
										pluginId: "books",
										activationId: "v1",
										id: "lookup",
										handlerId: "lookup",
										name: "lookup",
										description: "lookup book",
										scope_use: ["cli"],
										parameters: Type.Object({ item: Type.String() }),
									},
								],
							}),
							async invokeTool({ input }) {
								actions.push(input);
								return { value: "found", effects: [] };
							},
						}),
				createToolEnvironment: () => ({ registrations: [], dispose() {} }),
				createSessionExecutionEnvironment: textEnvironment,
				resolveSystemPromptOptions: () => ({ customPrompt: "SDK product instructions", scenario: "cli" }),
			},
		};
	}
	async function open(path?: string, revision?: string) {
		const { session, diagnostics } = await createCodingAgentSession(options(path, revision));
		expect(diagnostics).toEqual([]);
		onTestFinished(() => session.close());
		return session;
	}
	return {
		open,
		options,
		root,
		cwd,
		frames,
		actions,
		runtime,
		grants,
		directory,
		waiting,
		fail: () => {
			fail = true;
		},
		pause: () => {
			pause = true;
		},
	};
}
