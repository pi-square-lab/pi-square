import type { RuntimeAgentRuntime, RuntimeAgentSession } from "../agents/index.js";
import { RUNTIME_AGENT_ERROR_CODES, RuntimeAgentError } from "../agents/index.js";
import { createRuntimeId } from "../id-generator.js";
import { RetryableCleanup, RetryableCloseController } from "../lifecycle/retryable-cleanup.js";
import type { RuntimeObservationPublisher } from "../observation/index.js";
import type { RuntimeResourceContext, RuntimeResources } from "./composed-runtime-factory.js";
import { RuntimeAgentInstancePool } from "./runtime-agent-instance-pool.js";
import type { RuntimeSessionCreateRequest } from "./session-backend.js";

export interface RuntimeAgentSessionIdentity {
	readonly sessionId: string;
}

/** 平台负责把可选持久化路径映射成稳定 Session identity。 */
export interface RuntimeAgentSessionIdentityResolver {
	resolve(request: RuntimeSessionCreateRequest): RuntimeAgentSessionIdentity | Promise<RuntimeAgentSessionIdentity>;
}

export interface RuntimeAgentSessionConfigurationContext {
	readonly request: RuntimeSessionCreateRequest;
	readonly sessionId: string;
	readonly resourceContext: RuntimeResourceContext;
}

/** 将通用 Host 请求适配成 Definition 自己校验的 Session configuration。 */
export interface RuntimeAgentSessionConfigurationResolver {
	resolve(context: RuntimeAgentSessionConfigurationContext): unknown | Promise<unknown>;
}

export interface RuntimeAgentSessionResourceFactoryContext extends RuntimeAgentSessionConfigurationContext {
	readonly agentSession: RuntimeAgentSession;
}

/** 简单 Definition 没有 activate() 时，由最终宿主提供 Conversation/Model 等环境资源。 */
export interface RuntimeAgentSessionResourceFactory {
	create(context: RuntimeAgentSessionResourceFactoryContext): Promise<RuntimeResources>;
}

export interface RuntimeAgentSessionResourcesOptions {
	readonly runtime: RuntimeAgentRuntime;
	readonly identity?: RuntimeAgentSessionIdentityResolver;
	readonly sessionConfiguration?: RuntimeAgentSessionConfigurationResolver;
	readonly fallbackResources?: RuntimeAgentSessionResourceFactory;
	readonly observationPublisher?: RuntimeObservationPublisher;
}

export interface RuntimeAgentAssemblyCreateInput {
	readonly request: RuntimeSessionCreateRequest;
	readonly sessionId: string;
}

export interface RuntimeAgentPreparedInstance {
	readonly identity: {
		readonly agentId: string;
		readonly instanceId: string;
		readonly revisionId: string;
	};
	readonly selection: RuntimeSessionCreateRequest["agent"];
}

type AcquiredResources = RuntimeResources & { dispose(): Promise<void> };

/** 两个入口各自跟踪完整创建事务，避免在已准入操作的中途再次检查关闭门。 */
export abstract class RuntimeAgentSessionResourceScope {
	private readonly instancePool: RuntimeAgentInstancePool;
	private readonly identity: RuntimeAgentSessionIdentityResolver;
	private readonly pendingCreations = new Set<Promise<unknown>>();
	private readonly closeController: RetryableCloseController;
	private closed = false;

	constructor(private readonly resourceOptions: RuntimeAgentSessionResourcesOptions) {
		this.instancePool = new RuntimeAgentInstancePool(resourceOptions);
		this.identity = resourceOptions.identity ?? createDefaultIdentityResolver();
		this.closeController = new RetryableCloseController({
			cleanup: async () => {
				await Promise.allSettled([...this.pendingCreations]);
				await this.instancePool.dispose();
			},
		});
	}

	prepareInstance(
		selection: NonNullable<RuntimeSessionCreateRequest["agent"]>,
	): Promise<RuntimeAgentPreparedInstance> {
		return this.trackCreation(async () => {
			if (!selection.instanceKey) {
				throw new RuntimeAgentError(
					RUNTIME_AGENT_ERROR_CODES.INVALID_INSTANCE,
					"Preparing a Runtime Agent Instance requires an instanceKey",
				);
			}
			const lease = await this.instancePool.acquire(selection);
			const identity = {
				agentId: lease.instance.agentId,
				instanceId: lease.instance.id,
				revisionId: lease.instance.revisionId,
			};
			await lease.release();
			return Object.freeze({
				identity: Object.freeze(identity),
				selection: Object.freeze({ ...selection, definitionRevisionId: identity.revisionId }),
			});
		});
	}

	dispose(): Promise<void> {
		this.closed = true;
		return this.closeController.run();
	}

	protected trackCreation<T>(create: () => Promise<T>): Promise<T> {
		if (this.closed) {
			return Promise.reject(
				new RuntimeAgentError(RUNTIME_AGENT_ERROR_CODES.CLOSED, "Runtime Agent Backend is closed"),
			);
		}
		// 初始化执行前登记，关闭必须等待 Plan 激活和失败回滚。
		const operation = Promise.resolve().then(create);
		this.pendingCreations.add(operation);
		return operation.then(
			(value) => {
				this.pendingCreations.delete(operation);
				return value;
			},
			(error: unknown) => {
				this.pendingCreations.delete(operation);
				throw error;
			},
		);
	}

	protected async resolveInput(request: RuntimeSessionCreateRequest): Promise<RuntimeAgentAssemblyCreateInput> {
		const { sessionId } = await this.identity.resolve(request);
		if (!sessionId || sessionId.trim() !== sessionId) {
			throw new RuntimeAgentError(
				RUNTIME_AGENT_ERROR_CODES.INVALID_INSTANCE,
				"Runtime Agent Session id must be a non-empty trimmed string",
			);
		}
		return { request, sessionId };
	}

	protected async createResources(
		input: RuntimeAgentAssemblyCreateInput,
		resourceContext: RuntimeResourceContext,
	): Promise<AcquiredResources> {
		const selection = input.request.agent;
		if (!selection) {
			throw new RuntimeAgentError(
				RUNTIME_AGENT_ERROR_CODES.INVALID_INSTANCE,
				"Runtime Agent Session Backend requires an explicit Agent selection",
			);
		}

		const cleanup = new RetryableCleanup();
		try {
			const instanceLease = await this.instancePool.acquire(selection);
			cleanup.add({ id: "instance-lease", phase: 2, cleanup: () => instanceLease.release() });
			const configurationContext: RuntimeAgentSessionConfigurationContext = { ...input, resourceContext };
			const configuration = this.resourceOptions.sessionConfiguration
				? await this.resourceOptions.sessionConfiguration.resolve(configurationContext)
				: selection.sessionConfiguration;
			const agentSession = await instanceLease.instance.createSession({
				sessionId: input.sessionId,
				configuration,
			});
			cleanup.add({ id: "agent-session", phase: 1, cleanup: () => agentSession.close() });
			const activatedResources = agentSession.readRuntimeResources();
			const resources =
				activatedResources ??
				(await this.resourceOptions.fallbackResources?.create({ ...configurationContext, agentSession }));
			if (!resources) {
				throw new RuntimeAgentError(
					RUNTIME_AGENT_ERROR_CODES.INVALID_INSTANCE,
					`Runtime Agent ${selection.id} must activate Runtime resources or use a Host resource factory`,
				);
			}
			// Plan 激活的资源归 Session；只有宿主补齐的资源需独立释放，校验失败也一样。
			if (!activatedResources && resources.dispose) {
				cleanup.add({ id: "fallback-resources", phase: 0, cleanup: () => resources.dispose?.() });
			}
			if (resources.snapshotProvider !== agentSession) {
				throw new RuntimeAgentError(
					RUNTIME_AGENT_ERROR_CODES.INVALID_INSTANCE,
					`Runtime Agent Session ${agentSession.id} must be the only Runtime Snapshot Provider`,
				);
			}
			if (resources.sessionId !== agentSession.id) {
				throw new RuntimeAgentError(
					RUNTIME_AGENT_ERROR_CODES.INVALID_INSTANCE,
					`Runtime Agent Session identity ${agentSession.id} does not match Runtime resources ${resources.sessionId}`,
				);
			}

			return {
				...resources,
				identity: { ...resources.identity, agentId: agentSession.agentId },
				snapshotProvider: agentSession,
				dispose: () => cleanup.run("Failed to close Runtime Agent Session resources"),
			};
		} catch (error) {
			try {
				await cleanup.run("Runtime Agent resource initialization rollback failed");
			} catch (cleanupError) {
				throw new AggregateError(
					[error, cleanupError],
					"Runtime Agent resource initialization and rollback failed",
					{ cause: error },
				);
			}
			throw error;
		}
	}
}

/** 仅激活 Agent 资源。调用者持有每次返回的租约，不创建执行会话或读写历史。 */
export class RuntimeAgentSessionResources extends RuntimeAgentSessionResourceScope {
	acquire(request: RuntimeSessionCreateRequest, context: RuntimeResourceContext): Promise<AcquiredResources> {
		return this.trackCreation(async () => this.createResources(await this.resolveInput(request), context));
	}
}

function createDefaultIdentityResolver(): RuntimeAgentSessionIdentityResolver {
	return {
		resolve: (request) => {
			if (request.sessionPath) {
				throw new Error("Resuming a Runtime Agent Session requires a platform identity resolver");
			}
			return { sessionId: `session-${createRuntimeId()}` };
		},
	};
}
