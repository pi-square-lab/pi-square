import {
	type PromptRequest,
	RuntimeHost,
	type RuntimeHostOptions,
	type RuntimeQueuePromptIfRunningOutcome,
	type RuntimeTurnPromptOutcome,
	type SessionConfig,
	type SessionExecutionMode,
} from "@tengen/runtime-core";
import { resolveLinuxBubblewrapBinary } from "../sandbox/binary-resolver.js";
import { getAvailableMacosSandboxExecPath } from "../sandbox/capability.js";
import { resolveWindowsSandboxHostBinary } from "../sandbox/windows-binary-resolver.js";
import { bindDesktopDurableProject, type DesktopDurableProject } from "./durable-project.js";

/** 在 prompt 进入 RuntimeHost 前补充产品侧上下文；实现不得抛错，失败时原样返回。 */
export type DesktopPromptRequestDecorator = (sessionId: string, request: PromptRequest) => Promise<PromptRequest>;

/**
 * 桌面进程的 RuntimeHost。
 *
 * 窗口、手机远程、自动化、Team 成员的轮次都经同一个实例的这几个入口进入，所以产品侧
 * 每轮上下文（如同空间兄弟项目，ADR-0159）在这里统一补，而不是散落到每个调用方。
 */
export interface DesktopRuntimeHostOptions extends RuntimeHostOptions {
	readonly durable?: DesktopDurableProject;
	readonly decoratePromptRequest: DesktopPromptRequestDecorator;
}

export function createDesktopRuntimeHost(
	options: Omit<DesktopRuntimeHostOptions, "sandboxHostPath" | "linuxBubblewrapPath" | "macosSandboxExecPath">,
): DesktopRuntimeHost {
	return new DesktopRuntimeHost({
		...options,
		sandboxHostPath: resolveWindowsSandboxHostBinary()?.path,
		linuxBubblewrapPath: resolveLinuxBubblewrapBinary()?.path,
		macosSandboxExecPath: getAvailableMacosSandboxExecPath(),
	});
}

export class DesktopRuntimeHost extends RuntimeHost {
	private readonly decoratePromptRequest: DesktopPromptRequestDecorator;

	private readonly project?: ReturnType<typeof bindDesktopDurableProject>;
	constructor({ decoratePromptRequest, durable, ...options }: DesktopRuntimeHostOptions) {
		const project = durable && bindDesktopDurableProject(durable, options);
		super(project?.options ?? options);
		this.project = project;
		this.decoratePromptRequest = decoratePromptRequest;
	}

	override async createSession(config: SessionConfig = {}) {
		// RuntimeHost 可能按路径合并 pending/active 请求；后端校验无法拦截这两种复用。
		return this.project
			? this.project.create(
					config,
					(prepared) => super.createSession(prepared),
					(id) => super.disposeSession(id),
				)
			: super.createSession(config);
	}

	override async setExecutionMode(sessionId: string, mode: SessionExecutionMode) {
		if (mode !== "sandbox" && this.project?.scopeFor(sessionId))
			throw new Error("Unsupported Durable execution mode");
		return super.setExecutionMode(sessionId, mode);
	}

	override async setGlobalExecutionMode(mode: SessionExecutionMode) {
		if (mode !== "sandbox" && this.project?.active().length) throw new Error("Unsupported Durable execution mode");
		return super.setGlobalExecutionMode(mode);
	}

	async resolveManagedSession(path: string) {
		return this.project?.lookup(path);
	}

	async readDesktopHistory(path: string) {
		const managed = await this.project?.readHistory(path);
		if (managed) return [...managed];
		return this.readSessionHistoryFromFile(path).history;
	}

	override async prompt(sessionId: string, request: PromptRequest): Promise<RuntimeTurnPromptOutcome> {
		return super.prompt(sessionId, await this.decorate(sessionId, request));
	}

	override async promptWhenAvailable(
		sessionId: string,
		request: PromptRequest,
		signal?: AbortSignal,
	): Promise<RuntimeTurnPromptOutcome> {
		return super.promptWhenAvailable(sessionId, await this.decorate(sessionId, request), signal);
	}

	override async queuePromptIfRunning(
		sessionId: string,
		request: PromptRequest,
	): Promise<RuntimeQueuePromptIfRunningOutcome> {
		return super.queuePromptIfRunning(sessionId, await this.decorate(sessionId, request));
	}

	private async decorate(sessionId: string, request: PromptRequest): Promise<PromptRequest> {
		try {
			return await this.decoratePromptRequest(sessionId, request);
		} catch {
			return request;
		}
	}
}
