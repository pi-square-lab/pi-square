import { lstat, mkdtemp, open, realpath, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { getPiSquareHomePath } from "@pi-square/action-rpc";
import {
	boundFileDigest,
	projectModelOption,
	projectServiceOption,
	remoteTool,
} from "@pi-square/cli-host/durable/text-binding";
import { codingAgentSessionShardPath } from "@pi-square/coding-agent/bootstrap";
import { operationDigest } from "@pi-square/runtime-node/durable";
import { app, type BrowserWindow, dialog } from "electron";
import { APP_RUNTIME_NAME } from "../../shared/app-identity.js";
import { SessionAdmissionError, type SessionAdmissionReason } from "../../shared/session-admission.js";
import { isWindowsCoexistBuild } from "../bootstrap/windows-coexist.js";
import {
	DEFAULT_CONVERSATION_CWD,
	DEFAULT_CONVERSATION_SESSION_DIR,
	readConfigSync,
} from "../config/desktop-config-store.js";
import { inspectSessionPath } from "../conversations/session-directory-protection.js";
import { isConversationCwd, resolveSessionDirForCwd } from "../conversations/session-paths.js";
import { mainT } from "../i18n/index.js";
import { getKnowledgeRoot } from "../knowledge/knowledge-layout.js";
import { createKnowledgeRecords } from "../knowledge/managed-records.js";
import { getAppLogger } from "../logger.js";
import { getDesktopModelCredentialStore } from "../models/model-credential-store.js";
import { onDesktopModelSettingsChanged } from "../models/model-settings-host.js";
import { readModelsConfigSync } from "../models/model-settings-service.js";
import { assertSandboxAvailableForMode, getSandboxCapability } from "../sandbox/capability.js";
import { onSshHostsChanged } from "../ssh/ssh-events.js";
import { coexistAutomation } from "./coexist-automation.js";
import { chooseCoexistBatch } from "./coexist-batch.js";
import { contentInstallation, contentOperations } from "./coexist-content.js";
import { chooseCoexistMcp, verifyCoexistMcp } from "./coexist-mcp.js";
import { chooseRemoteProject } from "./coexist-remote.js";
import { coexistSkills } from "./coexist-skills.js";
import { desktopDurableEntries } from "./durable-entries.js";
import { getOrCreateSharedModelRuntime } from "./host-services.js";
import { createManagedDesktopProject } from "./managed-project.js";
import { resolveLocalModel, sessionCatalogModel, sessionModelKey } from "./session-model.js";

// 仅在独立确认后读取项目根的一份指令，不沿父目录或用户目录搜索。
async function captureProjectContext(cwd: string, root: string) {
	if (boundFileDigest(cwd, "desktop-text") !== root) throw new Error("Desktop binding changed");
	const path = join(cwd, "AGENTS.md");
	const file = await lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return;
		throw error;
	});
	if (!file) return {};
	if (!file.isFile() || file.nlink !== 1n || !file.ino || (await realpath(path)) !== path)
		throw new Error(mainT("runtime.projectContextInvalid"));
	const handle = await open(path, "r");
	try {
		const stat = await handle.stat({ bigint: true });
		if (stat.dev !== file.dev || stat.ino !== file.ino || stat.nlink !== 1n || stat.size > 32768n)
			throw new Error(mainT("runtime.projectContextInvalid"));
		const bytes = Buffer.alloc(Number(stat.size) + 1);
		const read = await handle.read(bytes, 0, bytes.length, 0);
		if (read.bytesRead !== Number(stat.size) || (await handle.stat({ bigint: true })).mtimeNs !== stat.mtimeNs)
			throw new Error(mainT("runtime.projectContextInvalid"));
		return { instructions: new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, read.bytesRead)) };
	} finally {
		await handle.close();
	}
}

function rejection(interactive: boolean, reason: SessionAdmissionReason, message: string) {
	const error = new Error(message);
	return interactive ? new SessionAdmissionError(reason, { cause: error }) : error;
}

function selection(
	cwd: string,
	remote?: Awaited<ReturnType<typeof chooseRemoteProject>>,
	interactive = false,
	requestedModel?: string,
) {
	const { projects, proxy } = readConfigSync();
	const conversation = interactive && cwd === DEFAULT_CONVERSATION_CWD;
	if (!conversation && !projects.some((p) => p.path === cwd))
		throw rejection(interactive, "invalid-project", "Unregistered project");
	if (remote) {
		if (remote.cwd !== cwd) throw new Error("Remote root changed");
		remote.verify();
	} else if (
		!conversation &&
		(!isAbsolute(cwd) || cwd.startsWith("\\\\") || isConversationCwd(cwd) || resolveSessionDirForCwd(cwd))
	)
		throw rejection(interactive, "invalid-project", "Invalid local project");
	const config = readModelsConfigSync();
	const key = interactive ? sessionModelKey(config, requestedModel) : config.defaultModel;
	const [name, id, ...rest] = key?.split("/") ?? [];
	if (!name || !id || rest.length) throw rejection(interactive, "missing-model", "Missing desktop model");
	const selected = resolveLocalModel(config.providers, name, id, interactive);
	if (typeof selected === "string") throw rejection(interactive, selected, "Unsupported desktop provider");
	const provider = config.providers[name];
	const alternatives = (provider.models ?? []).filter(
		(m) =>
			m.id !== id &&
			!m.imageGeneration &&
			(!m.modelId || m.modelId === m.id) &&
			(m.api ?? provider.api) === selected.api &&
			provider.models?.filter((other) => other.id === m.id).length === 1,
	);
	return { ...selected, alternatives, proxy, root: remote?.root ?? boundFileDigest(cwd, "desktop-text") };
}

function localModel(providers: ReturnType<typeof readModelsConfigSync>["providers"], name: string, id: string) {
	const result = resolveLocalModel(providers, name, id, false);
	return typeof result === "string" ? undefined : result;
}

// 单独选择跨服务范围，不能把同一服务的备选授权解释为允许向另一个账号发送历史。
async function chooseService(
	window: BrowserWindow,
	cwd: string,
	primary: ReturnType<typeof selection>,
	models: string,
) {
	const { providers } = readModelsConfigSync();
	const registry = getOrCreateSharedModelRuntime();
	const registered = registry.find(primary.name, primary.id);
	const base = registered && !registry.isRemote(registered) && sessionCatalogModel(registered, primary.headers);
	if (!base) throw new Error("Unavailable managed model");
	const vault = getDesktopModelCredentialStore();
	const choices = Object.keys(providers)
		.sort()
		.flatMap((name) => {
			if (name === primary.name || providers[name].useProxy !== primary.useProxy) return [];
			return (providers[name].models ?? []).flatMap(({ id }) => {
				const selected = localModel(providers, name, id);
				if (
					!selected ||
					selected.api !== primary.api ||
					selected.definition.reasoning ||
					selected.credentialRef === primary.credentialRef ||
					!vault.has(selected.credentialRef)
				)
					return [];
				const model = registry.find(name, id);
				if (
					!model ||
					registry.isRemote(model) ||
					model.id !== id ||
					model.provider !== name ||
					model.api !== selected.api ||
					model.baseUrl !== selected.baseUrl ||
					!projectServiceOption(base, model)
				)
					return [];
				return [{ model, selected }];
			});
		});
	for (const [index, choice] of choices.entries()) {
		if (window.isDestroyed()) return;
		const { name, id, baseUrl } = choice.selected;
		const next = index + 1 < choices.length;
		const { response } = await dialog.showMessageBox(window, {
			type: "warning",
			message: mainT("runtime.projectServiceConfirm"),
			detail: mainT("runtime.projectServiceScope", {
				cwd,
				models,
				endpoint: primary.baseUrl,
				model: `${name}/${id}`,
				service: baseUrl,
			}),
			buttons: [
				mainT("runtime.projectServiceKeep"),
				mainT("runtime.projectServiceAllow"),
				...(next ? [mainT("runtime.projectServiceNext")] : []),
			],
			defaultId: 0,
			cancelId: 0,
		});
		if (response === 1) return choice;
		if (!next || response !== 2) return;
	}
}

/** 只接受本次启动时用户明确选择的已登记项目，参数不承载路径、端点或权限。 */
export async function chooseCoexistProject(window: BrowserWindow) {
	return chooseProject(window);
}

/** 目录来自窗口，只是申请目标；专项、未登记路径和对话子目录不能据此签发租约。 */
export async function chooseInteractiveProject(window: BrowserWindow, cwd: string, modelKey?: string) {
	try {
		if (window.isDestroyed()) return;
		if (
			!cwd ||
			process.argv.some((arg) => arg === "--pi-square-smoke" || arg.startsWith("--pi-square-managed-")) ||
			(!app.isPackaged && process.env.PI_SQUARE_DESKTOP_RUNTIME_CANARY === "1") ||
			(cwd !== DEFAULT_CONVERSATION_CWD && !readConfigSync().projects.some((p) => p.path === cwd))
		)
			throw new SessionAdmissionError("invalid-project");
		return await chooseProject(window, cwd, modelKey);
	} catch (cause) {
		if (window.isDestroyed()) return;
		if (cause instanceof SessionAdmissionError) throw cause;
		throw new SessionAdmissionError("initialization-failed", { cause });
	}
}

async function chooseProject(window: BrowserWindow, requestedCwd?: string, requestedModel?: string) {
	const interactive = requestedCwd !== undefined;
	const conversation = interactive && requestedCwd === DEFAULT_CONVERSATION_CWD;
	if (app.name !== APP_RUNTIME_NAME) throw new Error("Unexpected desktop identity");
	isWindowsCoexistBuild(app.isPackaged, process.platform, app.name, process.execPath);
	const explicit = process.argv.some((arg) => arg.startsWith("--pi-square-managed-"));
	// 首次启动先让用户配置项目、模型与凭据。未签发租约不开放会话。
	if (!interactive && !explicit && (!readConfigSync().projects.length || !readModelsConfigSync().defaultModel)) return;
	const resumeOnly = process.argv.includes("--pi-square-managed-resume");
	if (
		resumeOnly &&
		process.argv.some((arg) => arg.startsWith("--pi-square-managed-") && arg !== "--pi-square-managed-resume")
	)
		throw new Error("Separate recovery scope required");
	const remoteMode = process.argv.includes("--pi-square-managed-remote");
	if (
		remoteMode &&
		process.argv.some((v) => v.startsWith("--pi-square-managed-") && v !== "--pi-square-managed-remote")
	)
		throw new Error("Separate remote scope required");
	const remote = remoteMode ? await chooseRemoteProject(window) : undefined;
	if (remoteMode && !remote) return;
	const picker =
		remote || interactive
			? undefined
			: await dialog.showOpenDialog(window, {
					title: mainT("runtime.selectManagedProject"),
					properties: ["openDirectory"],
				});
	if (picker && (picker.canceled || picker.filePaths.length !== 1)) return;
	const cwd = requestedCwd ?? remote?.cwd ?? picker!.filePaths[0];
	if (!remote && typeof (await inspectSessionPath(cwd, "directory")) === "string")
		throw rejection(interactive, "invalid-project", "Invalid local project");
	const selected = selection(cwd, remote, interactive, requestedModel);
	const { name, id, baseUrl, credentialRef, proxy, useProxy, root } = selected;
	const vault = getDesktopModelCredentialStore();
	if (!vault.has(credentialRef)) throw rejection(interactive, "missing-credential", "Missing local model credential");
	const scheduling = process.argv.includes("--pi-square-managed-automation");
	const batching = process.argv.includes("--pi-square-managed-batch");
	const contentMode = process.argv.includes("--pi-square-managed-content");
	if ([contentMode, batching, scheduling].filter(Boolean).length > 1)
		throw new Error("Separate managed scopes required");
	const installed = contentMode ? contentInstallation() : undefined;
	if (contentMode && !installed) throw new Error("Missing content plugin");
	const localProject =
		!conversation &&
		(!explicit || resumeOnly || process.argv.includes("--pi-square-managed-project")) &&
		!remote &&
		!contentMode &&
		!scheduling &&
		!batching &&
		!process.argv.includes("--pi-square-managed-knowledge");
	if (!localProject && !conversation && (selected.api !== "openai-responses" || selected.definition.reasoning))
		throw new Error("Unsupported dedicated workflow protocol");
	const canChooseTeam =
		localProject && !selected.headers && selected.api === "openai-responses" && !selected.definition.reasoning;
	const confirmation = await dialog.showMessageBox(window, {
		type: "question",
		message: mainT(conversation ? "runtime.conversationConfirm" : "runtime.confirmManagedProject"),
		detail: conversation
			? mainT("runtime.conversationScope", { model: `${name}/${id}`, endpoint: baseUrl })
			: remote
				? mainT("runtime.remoteScope", { cwd, host: remote.endpoint, model: `${name}/${id}`, endpoint: baseUrl })
				: installed
					? mainT("runtime.contentScope", {
							cwd,
							model: `${name}/${id}`,
							endpoint: baseUrl,
							version: installed.version,
							root: installed.root,
						})
					: [
							resumeOnly && mainT("runtime.managedCreationPaused"),
							mainT("runtime.managedProjectScope", { cwd, model: `${name}/${id}`, endpoint: baseUrl }),
						]
							.filter(Boolean)
							.join("\n\n"),
		buttons: [
			mainT("runtime.useManagedProject"),
			mainT("runtime.cancelManagedProject"),
			...(localProject ? [mainT("runtime.workspaceTools"), mainT("runtime.connectedProjectTools")] : []),
			...(canChooseTeam ? [mainT("runtime.teamTextChoice")] : []),
		],
		...(installed || remote
			? { checkboxLabel: mainT("runtime.mcpProvision"), checkboxChecked: false }
			: !conversation &&
				!scheduling &&
				!batching && { checkboxLabel: mainT("runtime.selectManagedMcp"), checkboxChecked: false }),
		defaultId: 1,
		cancelId: 1,
	});
	const useFiles = localProject && confirmation.response === 2;
	const useConnected = localProject && confirmation.response === 3;
	const teamRequested = canChooseTeam && confirmation.response === 4;
	if ((!useFiles && !useConnected && !teamRequested && confirmation.response !== 0) || window.isDestroyed()) return;
	// Team 仅获得所选模型的文本权限，不能因普通项目启用工具而继承它们。
	const teamAllowed =
		teamRequested &&
		(
			await dialog.showMessageBox(window, {
				type: "question",
				message: mainT("runtime.teamTextConfirm"),
				detail: mainT("runtime.teamTextScope", { cwd, model: `${name}/${id}`, endpoint: baseUrl }),
				buttons: [mainT("runtime.teamTextDecline"), mainT("runtime.teamTextAllow")],
				defaultId: 0,
				cancelId: 0,
			})
		).response === 1;
	if (window.isDestroyed()) return;
	const team = teamAllowed ? await import("../agent-teams/managed-team-project.js") : undefined;
	const provisionOption = !resumeOnly && { checkboxLabel: mainT("runtime.mcpProvision"), checkboxChecked: false };
	const connected = useConnected
		? await dialog.showMessageBox(window, {
				type: "question",
				message: mainT("runtime.connectedProjectTools"),
				detail: mainT("runtime.connectedToolsScope", { cwd, model: `${name}/${id}`, endpoint: baseUrl }),
				buttons: [
					mainT("runtime.connectedPlugins"),
					mainT("runtime.cancelManagedProject"),
					mainT("runtime.connectedMcp"),
				],
				...provisionOption,
				defaultId: 1,
				cancelId: 1,
			})
		: undefined;
	if (connected && (window.isDestroyed() || (connected.response !== 0 && connected.response !== 2))) return;
	const dynamic = connected && {
		source: connected.response === 0 ? ("plugin" as const) : ("mcp" as const),
		provision: !resumeOnly && !!connected.checkboxChecked,
	};
	const files = useFiles
		? await dialog.showMessageBox(window, {
				type: "question",
				message: mainT("runtime.workspaceTools"),
				detail: mainT("runtime.workspaceScope", { cwd, model: `${name}/${id}`, endpoint: baseUrl }),
				...provisionOption,
				buttons: [
					mainT("runtime.workspaceReadCreate"),
					mainT("runtime.cancelManagedProject"),
					mainT("runtime.workspaceEditable"),
					mainT("runtime.workspaceCommands"),
				],
				defaultId: 1,
				cancelId: 1,
			})
		: undefined;
	if (files && (![0, 2, 3].includes(files.response) || window.isDestroyed())) return;
	const commands = files?.response === 3;
	const edit = commands || files?.response === 2 ? true : undefined;
	let command: { windowsSandboxHostPath: string; shellPath: string; background?: true } | undefined;
	if (commands) {
		const answer = await dialog.showMessageBox(window, {
			type: "warning",
			message: mainT("runtime.workspaceCommands"),
			detail: mainT("runtime.workspaceCommandScope", { cwd, model: `${name}/${id}`, endpoint: baseUrl }),
			checkboxLabel: mainT("runtime.workspaceBackgroundOptIn"),
			checkboxChecked: false,
			buttons: [mainT("runtime.useManagedProject"), mainT("runtime.cancelManagedProject")],
			defaultId: 1,
			cancelId: 1,
		});
		if (answer.response !== 0 || window.isDestroyed()) return;
		// 项目选择早于后台预热，不能把尚未探测当作平台不可用。
		await assertSandboxAvailableForMode("sandbox", async () => "sandbox");
		if (window.isDestroyed()) return;
		const platform = getSandboxCapability();
		if (
			platform.status !== "available" ||
			platform.backend !== "windows-host" ||
			(answer.checkboxChecked && !platform.features?.processTreeKill) ||
			!platform.binaryPath ||
			!process.env.SystemRoot
		)
			throw new Error(mainT("runtime.commandUnavailable"));
		command = {
			windowsSandboxHostPath: await realpath(platform.binaryPath),
			...(answer.checkboxChecked && { background: true as const }),
			shellPath: await realpath(
				join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
			),
		};
	}
	if ((scheduling || batching) && confirmation.checkboxChecked) throw new Error("Unsupported managed tools");
	const content = installed && {
		version: installed.version,
		provision: !!confirmation.checkboxChecked,
		connect: contentOperations,
	};
	const wantsMcp = !conversation && !useFiles && !dynamic && !remote && !content && confirmation.checkboxChecked;
	if (wantsMcp && selected.headers) throw rejection(interactive, "invalid-headers", "Unsupported MCP headers");
	if (wantsMcp && (selected.api !== "openai-responses" || selected.definition.reasoning))
		throw new Error("Unsupported preselected MCP protocol");
	if (wantsMcp && boundFileDigest(cwd, "desktop-text") !== root) throw new Error("Desktop binding changed");
	const mcp = wantsMcp ? await chooseCoexistMcp(window, cwd, resumeOnly) : undefined;
	if (wantsMcp && !mcp) return;
	const registry = getOrCreateSharedModelRuntime();
	const registered = registry.find(name, id);
	if (!registered || registry.isRemote(registered))
		throw rejection(interactive, "model-unavailable", "Unavailable managed model");
	if (
		registered.provider !== name ||
		registered.id !== id ||
		registered.baseUrl !== baseUrl ||
		registered.api !== selected.api ||
		!!registered.reasoning !== (selected.definition.reasoning ?? !!selected.definition.reasoningLevels?.length)
	)
		throw rejection(interactive, "model-mismatch", "Invalid managed model");
	const model = sessionCatalogModel(registered, selected.headers);
	if (!model) throw rejection(interactive, "invalid-headers", "Unapproved model headers");
	const choices =
		localProject && !mcp
			? selected.alternatives
					.flatMap(({ id, reasoning }) => {
						const option = registry.find(name, id);
						const candidate =
							option && !registry.isRemote(option) && sessionCatalogModel(option, selected.headers);
						return candidate && !!candidate.reasoning === !!reasoning && projectModelOption(model, candidate)
							? [candidate]
							: [];
					})
					// 先保留旧构建按名称选出的非推理清单，新增候选不能挤掉原授权。
					.sort(
						(a, b) => Number(!!a.reasoning) - Number(!!b.reasoning) || (a.id < b.id ? -1 : a.id === b.id ? 0 : 1),
					)
					.slice(0, 32)
			: [];
	const plain = choices.filter((m) => !m.reasoning);
	const hasReasoningOptions = plain.length < choices.length;
	const offerPlain = hasReasoningOptions && plain.length > 0;
	const defaultId = Number(choices.length > 0) + Number(offerPlain);
	const names = (items: typeof choices) => [model, ...items].map((m) => `${m.provider}/${m.id}`).join("\n");
	const grant =
		localProject && !mcp
			? await dialog.showMessageBox(window, {
					type: "question",
					message: mainT(choices.length ? "runtime.projectModels" : "runtime.projectCompressionConfirm"),
					detail: [
						mainT(choices.length ? "runtime.projectModelsScope" : "runtime.projectDefaultScope", {
							cwd,
							models: names(choices),
							endpoint: baseUrl,
						}),
						...(hasReasoningOptions
							? [
									mainT("runtime.projectReasoningOptions", {
										models: choices
											.filter((m) => m.reasoning)
											.map((m) => `${m.provider}/${m.id}`)
											.join("\n"),
									}),
								]
							: []),
						mainT("runtime.projectCompressionScope"),
					].join("\n\n"),
					checkboxLabel: mainT("runtime.projectCompression"),
					checkboxChecked: true,
					buttons: [
						...(choices.length ? [mainT("runtime.projectModelsAllow")] : []),
						...(offerPlain ? [mainT("runtime.projectPlainAlternates")] : []),
						mainT("runtime.projectDefaultOnly"),
						mainT("runtime.cancelManagedProject"),
					],
					defaultId,
					cancelId: defaultId + 1,
				})
			: undefined;
	if (window.isDestroyed() || (grant && (grant.response < 0 || grant.response > defaultId))) return;
	const additionalModels =
		choices.length && grant?.response === 0 ? choices : offerPlain && grant?.response === 1 ? plain : undefined;
	const plainScope = !model.reasoning && !additionalModels?.some((m) => m.reasoning);
	const extra =
		localProject && !mcp && plainScope
			? await chooseService(window, cwd, selected, names(additionalModels ?? []))
			: undefined;
	if (window.isDestroyed()) return;
	const models = names([...(additionalModels ?? []), ...(extra ? [extra.model] : [])]);
	const endpoints = extra ? `${baseUrl}\n${extra.selected.baseUrl}` : baseUrl;
	const allowReview = plainScope && !extra;
	const contextGrant =
		localProject && !mcp
			? await dialog.showMessageBox(window, {
					type: "question",
					message: mainT("runtime.projectContextConfirm"),
					...(allowReview && { checkboxLabel: mainT("runtime.projectChildOptIn"), checkboxChecked: false }),
					detail: mainT("runtime.projectContextScope", {
						cwd,
						models,
						endpoint: endpoints,
					}),
					buttons: [
						mainT("runtime.projectContextAllow"),
						mainT("runtime.projectContextLimited"),
						mainT("runtime.cancelManagedProject"),
					],
					defaultId: 1,
					cancelId: 2,
				})
			: undefined;
	if (window.isDestroyed() || (contextGrant && ![0, 1].includes(contextGrant.response))) return;
	const effects =
		contextGrant?.response === 0 && dynamic?.source === "plugin"
			? await dialog.showMessageBox(window, {
					type: "question",
					message: mainT("runtime.projectEffectsConfirm"),
					detail: mainT("runtime.projectEffectsScope", { cwd }),
					checkboxLabel: mainT("runtime.projectEffectsOptIn"),
					checkboxChecked: false,
					buttons: [mainT("runtime.useManagedProject"), mainT("runtime.cancelManagedProject")],
					defaultId: 0,
					cancelId: 1,
				})
			: undefined;
	if (window.isDestroyed() || (effects && effects.response !== 0)) return;
	const productContext =
		contextGrant?.response === 0
			? {
					...(await captureProjectContext(cwd, root)),
					...(effects?.checkboxChecked && { pluginEffects: true as const }),
					...(allowReview && contextGrant.checkboxChecked && { manualChildren: true as const }),
				}
			: undefined;
	if (window.isDestroyed()) return;
	const directory = conversation ? DEFAULT_CONVERSATION_SESSION_DIR : codingAgentSessionShardPath(cwd);
	const entries = desktopDurableEntries();
	const lease = new AbortController();
	// 原 32 个身份保留给旧会话和固定授权场景。新窗口身份也必须从本次确认的项目租约派生。
	const subject = operationDigest([
		conversation ? "pi-square-conversation-v1" : "pi-square-project-v1",
		root,
		credentialRef,
		model.provider,
		model.id,
		model.baseUrl,
		...(selected.headers ? ["project-headers-v1", operationDigest(Object.entries(selected.headers))] : []),
		...(model.api !== "openai-responses" ? [model.api] : []),
		...(model.reasoning
			? ["project-reasoning-v1", model.reasoningLevels ?? [], model.defaultReasoningLevel ?? null]
			: []),
		...(mcp ? ["mcp-v1", mcp.server, mcp.url, mcp.tool] : []),
		...(installed ? ["content-v1", installed] : []),
		...(files ? ["workspace-v1"] : []),
		...(edit ? ["workspace-edit-v1"] : []),
		...(command ? ["workspace-command-v1", command] : []),
		...(dynamic ? ["project-tools-v1", dynamic.source] : []),
		...(additionalModels ? ["project-models-v1", models] : []),
		...(extra
			? [
					"project-service-v1",
					extra.selected.name,
					extra.selected.id,
					extra.selected.baseUrl,
					extra.selected.credentialRef,
				]
			: []),
		...(productContext ? ["product-context-v1"] : []),
		...(productContext?.manualChildren ? ["manual-review-v1"] : []),
		...(productContext?.pluginEffects ? ["plugin-effects-v1"] : []),
	]);
	const families = Array.from({ length: 32 }, (_, index) => operationDigest([subject, index]));
	const verify = () => {
		lease.signal.throwIfAborted();
		try {
			if (!vault.has(credentialRef)) throw new Error("Primary service credential removed");
			if (!isDeepStrictEqual(selected, selection(cwd, remote, interactive, requestedModel)))
				throw new Error("Desktop binding changed");
			if (mcp) verifyCoexistMcp(cwd, mcp);
			if (installed && !isDeepStrictEqual(installed, contentInstallation()))
				throw new Error("Plugin installation changed");
			if (
				extra &&
				(!vault.has(extra.selected.credentialRef) ||
					!isDeepStrictEqual(
						extra.selected,
						localModel(readModelsConfigSync().providers, extra.selected.name, extra.selected.id),
					))
			)
				throw new Error("Additional service changed");
		} catch (cause) {
			lease.abort();
			throw new Error(mainT("runtime.managedModelRejected"), { cause });
		}
	};
	const readCredential = (ref: string, signal: AbortSignal) => {
		signal.throwIfAborted();
		verify();
		const value = vault.get(ref);
		// 记录存在并不保证仍能解密；恢复同名记录也不能复用已失效的授权。
		if (!value?.trim()) {
			lease.abort();
			throw new Error(mainT("runtime.managedModelRejected"));
		}
		return value;
	};
	const resolveCredential = async (signal: AbortSignal) => readCredential(credentialRef, signal);
	const batchRecords = batching
		? await chooseCoexistBatch(window, cwd, {
				entries,
				model,
				subject,
				resolveCredential,
				proxy,
				useProxy,
				signal: lease.signal,
				verify,
			})
		: undefined;
	if (batching && !batchRecords) return;
	const scheduler = scheduling
		? coexistAutomation(window, cwd, `${name}/${id}`, baseUrl, lease.signal, verify)
		: undefined;
	let commandTempRoot: string | undefined;
	const createProject = () => {
		const base = {
			entries,
			directory,
			executionMode: "sandbox" as const,
			model,
			projectHeaders: selected.headers,
			proxy,
			useProxy,
			scope: { family: families[0], subject, revision: "v1", cwd, agentId: "coding-agent" },
			interactiveTextFamilies: new Set(families),
			leases: new Map(families.map((id) => [id, lease.signal] as const)),
			resolveCredential,
		};
		// 普通对话只复用按需身份和模式指令，不构造项目工具或审批入口。
		if (conversation)
			return createManagedDesktopProject({
				...base,
				desktopText: { verify, projectFamilies: true, conversation: true },
			});
		return createManagedDesktopProject({
			...base,
			automation: scheduler?.authorize,
			interactiveSkills: localProject && !mcp ? coexistSkills(window, cwd, models, endpoints, verify) : undefined,
			desktopText: {
				verify,
				projectFamilies: localProject && !mcp ? true : undefined,
				autoCompaction: grant?.checkboxChecked ? true : undefined,
				productContext,
				dynamic,
				async confirmOperation(detail, signal) {
					if (window.isDestroyed() || signal.aborted) return false;
					verify();
					const decision = await dialog.showMessageBox(window, {
						type: "warning",
						message: mainT("runtime.projectOperation"),
						detail,
						buttons: [mainT("runtime.projectAllowOnce"), mainT("runtime.projectDeny")],
						defaultId: 1,
						cancelId: 1,
						signal,
					});
					return !window.isDestroyed() && !signal.aborted && decision.response === 0;
				},
				additionalModels,
				additionalService: extra && {
					model: extra.model,
					resolveCredential: async (signal) => readCredential(extra.selected.credentialRef, signal),
				},
				mcp,
				workspace: files && { provision: !resumeOnly && !!files.checkboxChecked, edit, command, commandTempRoot },
				content,
				remote: remote && { connect: remote.connect, provision: !!confirmation.checkboxChecked },
				async showPendingOperations(count, references) {
					if (window.isDestroyed()) return;
					await dialog.showMessageBox(window, {
						type: "warning",
						message: mainT("runtime.managedPendingOperations"),
						detail: mainT("runtime.managedPendingDetail", { count, references: references.join("\n") }),
						buttons: [mainT("runtime.mcpPause")],
						signal: lease.signal,
					});
				},
				async confirmInterruptedTool(operationId, tool, status, signal) {
					if (!files || window.isDestroyed() || signal.aborted) return false;
					if (
						tool !== "read_project_file" &&
						tool !== "create_project_file" &&
						!(edit && tool === "edit_project_file") &&
						!(command && tool === "run_project_command")
					)
						return false;
					const { response } = await dialog.showMessageBox(window, {
						type: "warning",
						message: mainT(
							status === "succeeded"
								? "runtime.workspaceInterruptedSuccess"
								: "runtime.workspaceInterruptedFailure",
						),
						detail: mainT("runtime.workspaceInterruptedReceipt", { cwd, tool, operationId }),
						buttons: [mainT("runtime.mcpResume"), mainT("runtime.mcpPause")],
						defaultId: 1,
						cancelId: 1,
						signal: AbortSignal.any([lease.signal, signal]),
					});
					return !window.isDestroyed() && !signal.aborted && !lease.signal.aborted && response === 0;
				},
				async confirmCancellation(operationId, outcome) {
					if ((!content && !mcp && !remote && !files && !dynamic) || window.isDestroyed()) return false;
					const { response } = await dialog.showMessageBox(window, {
						type: "question",
						message: outcome
							? mainT(
									outcome === "completed"
										? "runtime.workspaceBackgroundCompleted"
										: "runtime.workspaceBackgroundFailed",
								)
							: mainT(
									dynamic
										? "runtime.projectToolCancelled"
										: files
											? "runtime.workspaceCancelled"
											: remote
												? "runtime.remoteCancelled"
												: content
													? "runtime.contentCancelled"
													: "runtime.mcpCancelled",
								),
						detail: outcome
							? mainT("runtime.workspaceBackgroundReceipt", { cwd, operationId })
							: mainT("runtime.mcpReceipt", {
									operationId,
									tool: dynamic
										? mainT("runtime.connectedProjectTools")
										: files
											? mainT("runtime.workspaceTools")
											: mcp
												? `${mcp.server}: ${mcp.tool.name}`
												: remote
													? remoteTool
													: "content_creation_execute",
								}),
						buttons: [mainT("runtime.mcpResume"), mainT("runtime.mcpPause")],
						defaultId: 1,
						cancelId: 1,
					});
					return !window.isDestroyed() && response === 0;
				},
			},
		});
	};

	verify();
	let project: ReturnType<typeof createProject>;
	try {
		if (command) commandTempRoot = await mkdtemp(join(await realpath(app.getPath("userData")), "pi-square-command-"));
		project = createProject();
		await project.prepareDirectory(!resumeOnly);
		verify();
	} catch (error) {
		if (commandTempRoot) await rm(commandTempRoot, { recursive: true, force: true });
		throw error;
	}
	let knowledgeRecords: ReturnType<typeof createKnowledgeRecords> | undefined;
	if (process.argv.includes("--pi-square-managed-knowledge")) {
		const knowledgeRoot = getKnowledgeRoot();
		const modelKey = `${model.provider}/${model.id}`;
		const check = () => {
			verify();
			const kb = readConfigSync().knowledgeBase;
			if (
				!kb?.enabled ||
				kb.processingModelKey !== modelKey ||
				(kb.processingModelReasoningLevel && kb.processingModelReasoningLevel !== "off")
			)
				throw new Error(mainT("runtime.knowledgeUnavailable"));
		};
		check();
		const consent = await dialog.showMessageBox(window, {
			type: "question",
			message: mainT("runtime.knowledgeConfirm"),
			detail: mainT("runtime.knowledgeScope", { root: knowledgeRoot, model: modelKey, endpoint: baseUrl }),
			buttons: [mainT("runtime.knowledgeEnable"), mainT("runtime.cancelManagedProject")],
			defaultId: 1,
			cancelId: 1,
		});
		if (consent.response !== 0 || window.isDestroyed()) return;
		check();
		const knowledgeSubject = operationDigest([
			"pi-square-knowledge-v1",
			knowledgeRoot,
			credentialRef,
			modelKey,
			baseUrl,
		]);
		const binding = { root: knowledgeRoot, subject: knowledgeSubject, entries, model };
		knowledgeRecords = createKnowledgeRecords({ ...binding, signal: lease.signal, verify: check });
		const { bindManagedKnowledgeService } = await import("../knowledge/knowledge-service.js");
		bindManagedKnowledgeService({
			...binding,
			signal: lease.signal,
			proxy,
			useProxy,
			resolveCredential,
			authorize(plan, key) {
				check();
				return plan.root === knowledgeRoot && key === modelKey ? lease.signal : undefined;
			},
		});
	}
	// 二次启动只请求显示确认，不从 argv 接受项目、模型或授权，也不撤销在途轮次。
	const pause = localProject ? new AbortController() : undefined;
	if (resumeOnly) pause?.abort();
	let confirming = false;
	async function requestPause(_event: unknown, argv: string[]) {
		if (!pause || pause.signal.aborted || confirming || window.isDestroyed() || lease.signal.aborted) return;
		const flags = argv.filter((arg) => arg.startsWith("--pi-square-managed-"));
		if (flags.length !== 1 || flags[0] !== "--pi-square-managed-resume") return;
		confirming = true;
		try {
			const { response } = await dialog.showMessageBox(window, {
				type: "question",
				message: mainT("runtime.pauseCreationConfirm"),
				detail: mainT("runtime.pauseCreationDetail", { cwd }),
				buttons: [mainT("runtime.pauseCreation"), mainT("runtime.keepCreating")],
				defaultId: 1,
				cancelId: 1,
				signal: lease.signal,
			});
			if (response === 0 && !window.isDestroyed() && !lease.signal.aborted) pause.abort();
		} catch {
			if (!lease.signal.aborted)
				getAppLogger("agent-runtime").warn("Managed creation pause confirmation unavailable");
		} finally {
			confirming = false;
		}
	}
	return {
		...project,
		textOnly:
			interactive && !files && !dynamic && !mcp && !teamAllowed && !productContext?.manualChildren
				? (true as const)
				: undefined,
		creationPaused: pause?.signal,
		batchRecords,
		scheduler,
		knowledgeRecords,
		connect(handlers: Parameters<typeof project.connect>[0]) {
			const teamBinding = team?.registerManagedTeamProject({
				entries,
				root: join(getPiSquareHomePath(), "team-sessions"),
				cwd,
				subject: operationDigest([
					"pi-square.team/1",
					root,
					credentialRef,
					model.provider,
					model.id,
					model.baseUrl,
				]),
				signal: lease.signal,
				creationPaused: pause?.signal,
				model,
				resolveCredential,
				useProxy,
				proxy,
				verify,
			});
			let group: ReturnType<typeof project.connect>;
			try {
				group = project.connect(handlers);
			} catch (error) {
				lease.abort();
				throw error;
			}
			const unsubscribe = onDesktopModelSettingsChanged(() => lease.abort());
			if (pause && !resumeOnly) app.on("second-instance", requestPause);
			const unsubscribeHost =
				remote &&
				onSshHostsChanged(() => {
					try {
						remote.verify();
					} catch {
						lease.abort();
					}
				});
			return {
				...group,
				async close() {
					unsubscribe();
					unsubscribeHost?.();
					if (pause && !resumeOnly) app.off("second-instance", requestPause);
					lease.abort();
					const results = await Promise.allSettled([
						knowledgeRecords?.drain(),
						batchRecords?.drain(),
						teamBinding?.close(),
					]);
					try {
						await group.close();
					} finally {
						if (commandTempRoot) await rm(commandTempRoot, { recursive: true, force: true, maxRetries: 3 });
					}
					const failures = results.filter((result) => result.status === "rejected").map((result) => result.reason);
					if (failures.length) throw new AggregateError(failures, "Managed project shutdown failed");
				},
			};
		},
	};
}
