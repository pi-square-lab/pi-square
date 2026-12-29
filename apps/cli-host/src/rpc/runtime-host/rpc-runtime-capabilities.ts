import {
	type ImHostBridge,
	RPC_FULL_SESSION_PROFILE,
	RPC_IM_SESSION_PROFILE,
	type RpcSessionCapabilities,
} from "@pi-square/coding-agent/rpc";
import { InitializationRollbackScope } from "@pi-square/runtime-core";
import { CliRpcSessionAdapter } from "../rpc-session-adapter.js";
import { CLI_RUNTIME_HOST_STARTUP_FAILURE, type CliWorkerAssembly } from "./cli-session-assembly.js";

// 没有真实压缩状态和执行观察端口，不伪造 get_state，也不提供本机文件写入或跨族切换。
const controlledProfile = Object.freeze({
	...RPC_FULL_SESSION_PROFILE,
	commands: Object.freeze([
		"prompt",
		"abort",
		"get_messages",
		"get_last_assistant_text",
		"get_session_stats",
		"set_session_name",
	] as const),
});

const textProfile = Object.freeze({
	...controlledProfile,
	commands: Object.freeze([...controlledProfile.commands, "get_state"] as const),
});

const imTextProfile = Object.freeze({
	...RPC_IM_SESSION_PROFILE,
	commands: Object.freeze(["prompt", "abort", "get_state"] as const),
});

export interface CreateRpcRuntimeCapabilitiesOptions {
	readonly assembly: CliWorkerAssembly;
	readonly textState: boolean;
	readonly captureImBridge?: () => (bridge: ImHostBridge) => () => void;
	readonly backend: "rpc" | "im";
}

export async function createRpcRuntimeCapabilities(
	options: CreateRpcRuntimeCapabilitiesOptions,
): Promise<RpcSessionCapabilities> {
	const { assembly } = options;
	const rollback = new InitializationRollbackScope();
	try {
		rollback.defer({ id: "cli-session-assembly", rollback: () => assembly.dispose() });
		if (options.captureImBridge && options.backend !== "im") throw new Error("Expected bound IM Worker");
		const profile = options.backend === "im" ? imTextProfile : options.textState ? textProfile : controlledProfile;
		const capabilities = new CliRpcSessionAdapter(profile, assembly, options.captureImBridge?.());
		rollback.commit();
		return capabilities;
	} catch (error) {
		return rollback.rollback(error, CLI_RUNTIME_HOST_STARTUP_FAILURE);
	}
}
