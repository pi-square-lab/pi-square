import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import {
	type ActionRpcEndpoint,
	getActionRpcEndpointFilePath,
	type LocalRpcRuntime,
	type LocalRpcServerHandle,
	removeActionRpcEndpointIfOwned,
	startLocalRpcServer,
	writeActionRpcEndpoint,
} from "@pi-square/action-rpc";
import { getAppLogger } from "../logger.js";

const log = getAppLogger("local-rpc");

export interface DesktopLocalRpcServerHandle {
	endpoint: ActionRpcEndpoint;
	close: () => Promise<void>;
}

export interface StartDesktopLocalRpcServerOptions {
	endpointFilePath?: string;
}

function createToken(): string {
	return randomBytes(32).toString("hex");
}

export async function startDesktopLocalRpcServer(
	runtime: LocalRpcRuntime,
	options: StartDesktopLocalRpcServerOptions = {},
): Promise<DesktopLocalRpcServerHandle> {
	const location = options.endpointFilePath
		? {
				env: {
					PI_SQUARE_HOME: dirname(options.endpointFilePath),
					PI_SQUARE_ACTION_RPC_ENDPOINT_FILE: options.endpointFilePath,
				},
			}
		: {};
	const endpointFilePath = getActionRpcEndpointFilePath(location);
	// 服务关闭时仍定位启动时的根，避免环境变量或指针变更误删其他实例的端点。
	const binding = { env: { PI_SQUARE_HOME: dirname(endpointFilePath) } };
	const token = createToken();
	log.info("server: starting", { endpointFilePath, debugEnabled: runtime.debug !== undefined });

	let server: LocalRpcServerHandle;
	try {
		server = await startLocalRpcServer(runtime, { host: "127.0.0.1", port: 0, token });
	} catch (error) {
		log.error("server: start failed", error);
		throw error;
	}

	try {
		writeActionRpcEndpoint(server.endpoint, binding);
	} catch (error) {
		await server.close();
		log.error("server: endpoint write failed", { endpointFilePath }, error);
		throw error;
	}

	log.info("server: started", {
		endpointFilePath,
		transport: server.endpoint.transport,
		url: server.endpoint.url,
		debugEnabled: runtime.debug !== undefined,
	});

	return {
		endpoint: server.endpoint,
		close: async () => {
			try {
				await server.close();
				log.info("server: closed", { endpointFilePath });
			} catch (error) {
				log.warn("server: close failed", error);
			}
			try {
				removeActionRpcEndpointIfOwned(server.endpoint, binding);
			} catch (error) {
				log.warn("server: endpoint removal failed", { endpointFilePath }, error);
			}
		},
	};
}
