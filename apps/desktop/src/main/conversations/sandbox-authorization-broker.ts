import type {
	CodingAgentSandboxAuthorizationDecision,
	CodingAgentSandboxAuthorizationFunctionRequest,
} from "@pi-square/coding-agent/function-extensions";

export type SandboxAuthorizationHandler = (
	request: CodingAgentSandboxAuthorizationFunctionRequest,
	signal?: AbortSignal,
) => Promise<CodingAgentSandboxAuthorizationDecision>;

/** Desktop renderer 生命周期与 Coding Agent sandbox authorization function 之间的可重绑路由。 */
export class DesktopSandboxAuthorizationBroker {
	private page?: { handler: SandboxAuthorizationHandler; lifetime: AbortController };

	isAvailable(): boolean {
		return this.page !== undefined;
	}

	/** 在向 Host 确认已接单时固定页面；实际显示前若已换页，不能转投新页面。 */
	get pageSignal(): AbortSignal | undefined {
		return this.page?.lifetime.signal;
	}

	readonly handle: SandboxAuthorizationHandler = async (request, signal) => {
		const page = this.page;
		if (!page || signal?.aborted) return "deny";
		const decision = await page.handler(request, signal);
		return this.page === page && !signal?.aborted ? decision : "deny";
	};

	setInteractiveHandler(handler: SandboxAuthorizationHandler): () => void {
		const previous = this.page;
		const page = { handler, lifetime: new AbortController() };
		this.page = page;
		previous?.lifetime.abort();
		return () => {
			if (this.page === page) this.page = undefined;
			page.lifetime.abort();
		};
	}
}

const sharedSandboxAuthorizationBroker = new DesktopSandboxAuthorizationBroker();

export function getDesktopSandboxAuthorizationBroker(): DesktopSandboxAuthorizationBroker {
	return sharedSandboxAuthorizationBroker;
}
