import type { startCliTextRuntime as startText } from "./durable/cli-runtime.js";

export {
	type RunAgentRuntimeCliOptions,
	runAgentRuntimeCli,
} from "./agent-runtime-selection.js";
export {
	NodeRpcClientTransport,
	type NodeRpcClientTransportOptions,
} from "./rpc/node-rpc-client-transport.js";
export {
	type ModelInfo,
	RpcClient,
	type RpcClientOptions,
	type RpcClientProcessLaunch,
	type RpcEventListener,
	resolveRpcClientProcessLaunch,
} from "./rpc/rpc-client.js";
export { installRpcStdoutGuard, type RpcStdoutGuard } from "./rpc/rpc-stdout-guard.js";
export {
	CLI_EXTENSION_EVENT_COMPATIBILITY_PROFILE,
	type CreateImRuntimeHostOptions,
	createImRuntimeHost,
	type PrepareRuntimeHostOptions,
	prepareImRuntimeHost,
	type RpcRuntimeHostExtensionIncompatible,
	type RpcRuntimeHostPreparation,
	type RpcRuntimeHostReady,
	type RpcRuntimeHostSessionIncompatible,
	runImRuntimeHost,
} from "./rpc/runtime-host/runtime-host.js";
export { runCli } from "./run-cli.js";

// 只有显式启用受管文本的 Node 宿主才需要加载 SQLite；普通 RPC 客户端不依赖它。
export const startCliTextRuntime: typeof startText = async (options) => {
	const runtime = await import("./durable/cli-runtime.js");
	return runtime.startCliTextRuntime(options);
};
