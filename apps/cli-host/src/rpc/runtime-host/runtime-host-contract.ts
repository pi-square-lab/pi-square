import type {
	CodingAgentBootstrap,
	CodingAgentExtensionCompatibilityAssessment,
	PrintModeOptions,
} from "@pi-square/coding-agent/bootstrap";
import type { RpcSessionCapabilities } from "@pi-square/coding-agent/rpc";
import type { RuntimeHostSession, RuntimeObservationHubView } from "@pi-square/runtime-core";
import type { CreateCliCodingAgentBootstrapOptions } from "../../coding-agent-bootstrap.js";
import type { CliDurableRuntime } from "../../durable/cli-runtime.js";
import type { CliPrintSessionAdapter } from "../../print-session-adapter.js";

export interface RpcRuntimeHostExtensionIncompatible {
	readonly kind: "extension-incompatible";
	readonly bootstrap: CodingAgentBootstrap;
	readonly sessionPath: string | undefined;
	readonly extensionCompatibility: CodingAgentExtensionCompatibilityAssessment;
}

type RuntimeOwner = { readonly worker: true };

export type RpcRuntimeHostReady = {
	readonly kind: "rpc";
	readonly bootstrap: CodingAgentBootstrap;
	readonly session: RuntimeHostSession;
	readonly observations: RuntimeObservationHubView;
	readonly capabilities: RpcSessionCapabilities;
} & RuntimeOwner;

export type RpcRuntimeHostPreparation = RpcRuntimeHostExtensionIncompatible | RpcRuntimeHostReady;

export type PrintRuntimeHostReady = {
	readonly kind: "print";
	readonly bootstrap: CodingAgentBootstrap;
	readonly session: RuntimeHostSession;
	readonly printSession: CliPrintSessionAdapter;
	/** 顶层受信调用在领取会话身份前已读完 stdin。 */
	readonly printOptions?: PrintModeOptions;
} & RuntimeOwner;

export type PrintRuntimeHostPreparation = RpcRuntimeHostExtensionIncompatible | PrintRuntimeHostReady;

/** JS 调用方仍可能传入退役的权限来源；必须先拒绝，不能解构丢弃后按默认策略运行。 */
export function assertNoRetiredHostOverrides(options: object): void {
	if (["sessionCatalog", "ownership", "htmlExporter", "createPluginRuntime"].some((option) => option in options))
		throw new Error("Unsupported CLI override for a bound Durable Worker");
}

export interface PrepareRuntimeHostOptions {
	readonly bootstrap: CodingAgentBootstrap;
	readonly conversationDir: string;
	/** 受信宿主指定随包进程入口；不接受 argv 或环境覆盖。 */
	readonly durableEntries?: string;
	/** 仅由嵌入宿主持有，不从 argv、设置或 RPC 帧构造。 */
	readonly durable?: {
		readonly runtime: CliDurableRuntime;
		readonly newSessions?: "durable";
		readonly workerOnly?: true;
	};
	readonly createSessionId?: () => string;
}

export interface CreateImRuntimeHostOptions
	extends Omit<PrepareRuntimeHostOptions, "bootstrap">,
		CreateCliCodingAgentBootstrapOptions {}
