import { ComposedRuntimeFactory, type ComposedRuntimeFactoryOptions } from "./composed-runtime-factory.js";
import { KernelRuntimeSessionBackend, type RuntimeSession } from "./kernel-runtime-session-backend.js";
import {
	type RuntimeAgentAssemblyCreateInput,
	RuntimeAgentSessionResourceScope,
	type RuntimeAgentSessionResourcesOptions,
} from "./runtime-agent-session-resources.js";
import {
	assessRuntimeHostSessionAssembly,
	type RuntimeHostSessionAssembly,
	type RuntimeHostSessionBackend,
	type RuntimeSessionCreateRequest,
} from "./session-backend.js";

export interface RuntimeAgentSessionAssemblyDecoratorContext {
	readonly request: RuntimeSessionCreateRequest;
	readonly session: RuntimeSession;
	readonly assembly: RuntimeHostSessionAssembly;
}

export interface RuntimeAgentSessionAssemblyBackendOptions extends RuntimeAgentSessionResourcesOptions {
	readonly engine?: Omit<
		ComposedRuntimeFactoryOptions<RuntimeAgentAssemblyCreateInput>,
		"createResources" | "observationPublisher"
	>;
	readonly decorateAssembly?: (
		context: RuntimeAgentSessionAssemblyDecoratorContext,
	) => RuntimeHostSessionAssembly | Promise<RuntimeHostSessionAssembly>;
	readonly mapCreationError?: (error: unknown) => unknown;
}

/**
 * 将 RuntimeHost 的 Agent 选择统一装配为 Agent Session、Kernel Runtime 和完整 Host Ports。
 * 产品只负责 Definition/Plan 和窄配置转换，不再实现第二套 Instance/Session 生命周期。
 */
export class RuntimeAgentSessionAssemblyBackend
	extends RuntimeAgentSessionResourceScope
	implements RuntimeHostSessionBackend
{
	private readonly kernelBackend: KernelRuntimeSessionBackend<RuntimeAgentAssemblyCreateInput>;

	constructor(private readonly options: RuntimeAgentSessionAssemblyBackendOptions) {
		super(options);
		this.kernelBackend = new KernelRuntimeSessionBackend({
			runtimeFactory: new ComposedRuntimeFactory({
				...options.engine,
				observationPublisher: options.observationPublisher,
				createResources: (input, resourceContext) => this.createResources(input, resourceContext),
			}),
		});
	}

	createAssembly(request: RuntimeSessionCreateRequest): Promise<RuntimeHostSessionAssembly> {
		return this.trackCreation(() => this.assembleSession(request));
	}

	private async assembleSession(request: RuntimeSessionCreateRequest): Promise<RuntimeHostSessionAssembly> {
		const session = await this.initializeRuntimeSession(request);
		try {
			const assessment = assessRuntimeHostSessionAssembly(session.createRuntimeHostAssemblyCandidate());
			if (!assessment.ready) {
				throw new Error(`RuntimeHost assembly is incomplete: ${assessment.missingPorts.join(", ")}`);
			}
			return this.options.decorateAssembly
				? await this.options.decorateAssembly({ request, session, assembly: assessment.assembly })
				: assessment.assembly;
		} catch (error) {
			try {
				await session.dispose();
			} catch (cleanupError) {
				throw new AggregateError([error, cleanupError], "Runtime Agent assembly validation and rollback failed", {
					cause: error,
				});
			}
			throw error;
		}
	}

	createRuntimeSession(request: RuntimeSessionCreateRequest): Promise<RuntimeSession> {
		return this.trackCreation(() => this.initializeRuntimeSession(request));
	}

	private async initializeRuntimeSession(request: RuntimeSessionCreateRequest): Promise<RuntimeSession> {
		try {
			const input = await this.resolveInput(request);
			return request.sessionPath ? await this.kernelBackend.resume(input) : await this.kernelBackend.create(input);
		} catch (error) {
			throw this.options.mapCreationError?.(error) ?? error;
		}
	}
}
