import {
	RuntimeAgentSessionResources,
	type RuntimeAgentSessionResourcesOptions,
	type RuntimeHostSessionBackend,
	type RuntimeResourceContext,
	type RuntimeResources,
	type RuntimeSessionCreateRequest,
} from "@pi-square/runtime-core";
import type { RuntimeSnapshotAcquireContext, RuntimeSnapshotProvider } from "@pi-square/runtime-core/kernel";
import { acquireProductTurn } from "./acquire-product-turn.js";

type TurnSources = Parameters<typeof acquireProductTurn>[1];
type ProductResources = RuntimeResources & {
	acquireTurn(context: RuntimeSnapshotAcquireContext): ReturnType<typeof acquireProductTurn>;
	dispose(): Promise<void>;
};

/** 产品层不依赖 Pi。后端取得存储写权后才可激活会话，并在交锁前释放该租约。 */
export type CodingAgentProductBackendFactory = (
	acquire: (request: RuntimeSessionCreateRequest, context: RuntimeResourceContext) => Promise<ProductResources>,
) => RuntimeHostSessionBackend;

export type ProductTurnBindings = WeakMap<RuntimeSnapshotProvider, TurnSources>;

export function createProductBackend(
	factory: CodingAgentProductBackendFactory,
	options: RuntimeAgentSessionResourcesOptions,
	bindings: ProductTurnBindings,
) {
	const scope = new RuntimeAgentSessionResources(options);
	const backend = factory(async (request, context) => {
		const resources = await scope.acquire(request, context);
		const sources = bindings.get(resources.snapshotProvider);
		if (!sources) {
			await resources.dispose();
			throw new Error("Missing Coding Agent product binding");
		}
		return { ...resources, acquireTurn: (turn) => acquireProductTurn(turn, sources) };
	});
	return {
		createAssembly: (request: RuntimeSessionCreateRequest) => backend.createAssembly(request),
		async dispose() {
			await backend.dispose?.();
			await scope.dispose();
		},
	};
}
