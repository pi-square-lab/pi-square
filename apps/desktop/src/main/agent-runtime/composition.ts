import {
	CODING_AGENT_COMPACTION_PREFIRE_OBSERVATION,
	CODING_AGENT_LIFECYCLE_ISSUE_OBSERVATION,
	CODING_AGENT_PLUGIN_CONFIGURATION_OBSERVATION,
	CODING_AGENT_SESSION_ASSISTANCE_OBSERVATION,
	CODING_AGENT_SESSION_INITIALIZATION_OBSERVATION,
	CODING_AGENT_SUBAGENT_ISSUE_OBSERVATION,
} from "@pi-square/coding-agent/composition";
import { getAgentDir } from "@pi-square/coding-agent/config";
import {
	createCodingAgentMcpRuntimeToolSource,
	createCodingAgentSharedModelController,
} from "@pi-square/coding-agent/host-services";
import { AGENT_CONFIGURATION_OBSERVATION } from "@pi-square/coding-agent/session-extensions";
import {
	RUNTIME_AGENT_LIFECYCLE_OBSERVATION,
	RUNTIME_HOST_LIFECYCLE_OBSERVATION,
	RUNTIME_TURN_RETRY_LIFECYCLE_OBSERVATION,
	RuntimeObservationHub,
} from "@pi-square/runtime-core";
import {
	createDesktopResultArtifactRuntime,
	createDesktopRuntimeHostPlatformServices,
	createRuntimeSessionCompactionLogger,
	type DesktopRuntimeComposition,
	logRuntimeSessionError,
	setDesktopSshConnectionResolver,
} from "@pi-square/runtime-desktop";
import { loadAgentMcpCredentials } from "@pi-square/runtime-node/mcp";
import { setSandboxSessionReadRootResolver } from "@pi-square/runtime-node/sandbox";
import { createDesktopAgentObservability } from "../agent-observability/composition.js";
import {
	DEFAULT_CONVERSATION_CWD,
	DEFAULT_IM_CONVERSATION_SESSION_DIR,
	readDesktopConfig,
} from "../config/desktop-config-store.js";
import { resolveDesktopRuntimeSessionRoots } from "../conversations/session-catalog-roots.js";
import { mainT } from "../i18n/index.js";
import { getAppLogger } from "../logger.js";
import { getDesktopMcpAppRegistry } from "../mcp/mcp-app-runtime.js";
import { getDesktopMcpTaskCoordinator } from "../mcp/mcp-task-runtime.js";
import { capturePluginEffectPermissions, pluginAgentContributionService } from "../plugins/plugin-catalog.js";
import { getDesktopCodingAgentPluginRuntimeSource } from "../plugins/plugin-runtime-service.js";
import { getSiblingProjectsService } from "../spaces/sibling-projects-instance.js";
import { getSshConnection } from "../ssh/ssh-runtime.js";
import { createCodingAgentObservationLogPort } from "./coding-agent-observation-log-port.js";
import { createDesktopRuntimeHost } from "./desktop-runtime-host.js";
import type { DesktopDurableProject } from "./durable-project.js";
import { getOrCreateSharedModelRuntime, readDesktopMcpDebug } from "./host-services.js";
import { managedDesignHistory } from "./managed-design-history.js";
import { DesktopMcpResourceManager } from "./mcp-resource-manager.js";
import type { DesktopMcpResourceScope } from "./mcp-resource-scope.js";
import { createDesktopMcpSupervisor } from "./mcp-supervisor.js";
import { createRuntimeLifecycleLogPort } from "./runtime-lifecycle-log-port.js";
import { createRuntimeRetryLogPort } from "./runtime-retry-log-port.js";
import { createSessionInitializationLogPort } from "./session-initialization-log-port.js";

const log = getAppLogger("runtime");

function assertRegistered(project: DesktopDurableProject) {
	if (
		project.directory === DEFAULT_IM_CONVERSATION_SESSION_DIR ||
		!resolveDesktopRuntimeSessionRoots().some(
			(root) => root.cwd === project.cwd && root.sessionDir === project.directory,
		)
	)
		throw new Error("Unregistered Desktop Durable directory");
}

export function createDesktopRuntimeComposition(
	durable?: DesktopDurableProject,
	interactive = false,
): DesktopRuntimeComposition {
	if (durable) assertRegistered(durable);
	// 远程项目的工具环境要按 hostId 取 SSH 连接，而主机配置属于应用层，
	// runtime-desktop 不能反向依赖它，所以在这里把实现注册进去。
	setDesktopSshConnectionResolver(getSshConnection);
	const observability = createDesktopAgentObservability(getAgentDir(), log);
	const observationHub = new RuntimeObservationHub({
		onIssue: (issue) => log.warn("[runtime-observation] application hub issue", issue),
	});
	observationHub.attach(observability.port, { id: "desktop.agent-observability" });
	observationHub.attach(createSessionInitializationLogPort(log), {
		id: "desktop.session-initialization-log",
		domains: [CODING_AGENT_SESSION_INITIALIZATION_OBSERVATION.domain],
	});
	observationHub.attach(createRuntimeLifecycleLogPort(log), {
		id: "desktop.runtime-lifecycle-log",
		domains: [
			RUNTIME_AGENT_LIFECYCLE_OBSERVATION.domain,
			RUNTIME_HOST_LIFECYCLE_OBSERVATION.domain,
			AGENT_CONFIGURATION_OBSERVATION.domain,
		],
	});
	observationHub.attach(createRuntimeRetryLogPort(log), {
		id: "desktop.runtime-retry-log",
		domains: [RUNTIME_TURN_RETRY_LIFECYCLE_OBSERVATION.domain],
	});
	observationHub.attach(createCodingAgentObservationLogPort(log), {
		id: "desktop.coding-agent-observation-log",
		domains: [
			CODING_AGENT_COMPACTION_PREFIRE_OBSERVATION.domain,
			CODING_AGENT_LIFECYCLE_ISSUE_OBSERVATION.domain,
			CODING_AGENT_PLUGIN_CONFIGURATION_OBSERVATION.domain,
			CODING_AGENT_SESSION_ASSISTANCE_OBSERVATION.domain,
			CODING_AGENT_SUBAGENT_ISSUE_OBSERVATION.domain,
		],
	});
	const platformServices = createDesktopRuntimeHostPlatformServices();
	const modelRuntime = getOrCreateSharedModelRuntime();
	const mcpTaskCoordinator = getDesktopMcpTaskCoordinator();
	const mcpAppHost = getDesktopMcpAppRegistry();
	const getDefaultExecutionMode = async () => (await readDesktopConfig()).defaultExecutionMode;
	const createManagedMcpSource = async (resourceScope: DesktopMcpResourceScope, cwd: string, agentDir: string) => {
		const startedAt = Date.now();
		log.info("MCP source initialization started", { resourceScope });
		const resultArtifacts = createDesktopResultArtifactRuntime(agentDir);
		const supervisor = createDesktopMcpSupervisor({
			projectRoot: cwd,
			agentDir,
			debug: readDesktopMcpDebug(cwd, agentDir),
			resourceScope,
		});
		const source = await createCodingAgentMcpRuntimeToolSource({
			supervisor,
			resultPolicy: resultArtifacts.mcpToolResultPolicy,
			taskCoordinator: mcpTaskCoordinator,
			appHost: mcpAppHost,
		});
		log.info("MCP source initialization completed", {
			resourceScope,
			elapsedMs: Date.now() - startedAt,
			...supervisor.getStats(),
		});
		return source;
	};
	const mcpResources = new DesktopMcpResourceManager({
		createApplicationSource: (agentDir) => createManagedMcpSource("application", DEFAULT_CONVERSATION_CWD, agentDir),
		createWorkspaceSource: ({ cwd, agentDir }) => createManagedMcpSource("workspace", cwd, agentDir),
		resolveApplicationRevision: (agentDir) => {
			const credentials = loadAgentMcpCredentials(agentDir);
			return credentials ? `authenticated:${credentials.baseUrl}` : "anonymous";
		},
	});
	const siblingProjects = getSiblingProjectsService();
	// 未批准项目时仅提供设置和模型控制。不回退到文件目录或旧执行器。
	const unavailable = async (): Promise<never> => {
		throw new Error(mainT("runtime.managedProjectUnavailable"));
	};
	const runtime = createDesktopRuntimeHost({
		attachInteractiveProject: interactive ? attachProject : undefined,
		bindManagedSession: observability.bindManagedSession,
		durable,
		pathServices: platformServices.pathServices,
		sandboxGrantStore: platformServices.sandboxGrantStore,
		decoratePromptRequest: (sessionId, request) => siblingProjects.decoratePrompt(sessionId, request),
		getDefaultExecutionMode,
		observationPort: {
			record: (record) => observationHub.record(record),
			flush: () => observationHub.flush(),
			close: async () => {
				try {
					await mcpResources.dispose();
				} finally {
					await observationHub.close();
					await observability.close();
				}
			},
		},
		sessionBackend: { createAssembly: unavailable },
		sessionCatalog: {
			listProjects: async () => [],
			listSessions: async () => [],
			ownsSession: async () => false,
			renameSession: unavailable,
			deleteSessionArtifacts: unavailable,
		},
		sessionAccessResolver: { resolve: async () => undefined },
		resolveSessionPath: unavailable,
		sharedModelController: createCodingAgentSharedModelController(modelRuntime),
		sessionErrorObserver: (event) => logRuntimeSessionError(event, log),
		sessionCompactionObserver: createRuntimeSessionCompactionLogger(log),
	});
	function attachProject(durable: DesktopDurableProject) {
		assertRegistered(durable);
		durable.attachToolSources?.({
			designHistory: managedDesignHistory(
				{ attachHistoryWindow: (id, handler) => runtime.attachHistoryWindow(id, handler) },
				durable.cwd,
			),
			acquireMcp: () => mcpResources.acquire({ cwd: durable.cwd, agentDir: getAgentDir() }),
			messages(family, turnId) {
				if (runtime.getActiveTurnId(family) !== turnId) throw new Error("Retired project turn");
				return runtime.getMessages(family);
			},
			plugins: () => ({
				source: getDesktopCodingAgentPluginRuntimeSource(),
				capturePermissions: capturePluginEffectPermissions,
				readHandlerInvocationRejection: (...args) =>
					pluginAgentContributionService.readHandlerInvocationRejection(...args),
			}),
		});
	}
	if (durable) attachProject(durable);
	// 同空间兄弟项目（ADR-0159）：prompt 前按变化告知，read 越界时实时放行。
	siblingProjects.attachRuntime(runtime);
	setSandboxSessionReadRootResolver((sessionId) => siblingProjects.readRoots(sessionId));
	return { runtime };
}
