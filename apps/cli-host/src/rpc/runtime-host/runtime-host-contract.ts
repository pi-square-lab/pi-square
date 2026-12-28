import type {
	CodingAgentBootstrap,
	CodingAgentExtensionCompatibilityAssessment,
	PrintModeOptions,
} from "@tengen/coding-agent/bootstrap";
import type {
	CodingAgentRuntimeComposition,
	CodingAgentRuntimeCompositionOptions,
} from "@tengen/coding-agent/composition";
import type { CodingAgentHtmlExportRuntime } from "@tengen/coding-agent/export-html";
import type { CodingAgentHistoricalSessionMigrationIncompatible } from "@tengen/coding-agent/historical-sessions";
import type { RpcSessionCapabilities } from "@tengen/coding-agent/rpc";
import type { RuntimeHostSession, RuntimeObservationHubView, RuntimeSessionCatalog } from "@tengen/runtime-core";
import type { FileConversationOwnershipManagerOptions } from "@tengen/runtime-node/conversation";
import type { CreateCliCodingAgentBootstrapOptions } from "../../coding-agent-bootstrap.js";
import type { CliDurableRuntime } from "../../durable/cli-runtime.js";
import type { CliPrintSessionAdapter } from "../../print-session-adapter.js";

export interface RpcRuntimeHostExtensionIncompatible {
	readonly kind: "extension-incompatible";
	readonly bootstrap: CodingAgentBootstrap;
	readonly sessionPath: string | undefined;
	readonly extensionCompatibility: CodingAgentExtensionCompatibilityAssessment;
}

export interface RpcRuntimeHostSessionIncompatible {
	readonly kind: "session-incompatible";
	readonly bootstrap: CodingAgentBootstrap;
	readonly sessionPath: string;
	readonly sessionCompatibility: CodingAgentHistoricalSessionMigrationIncompatible;
}

type RuntimeOwner =
	| { readonly worker: false; readonly runtime: CodingAgentRuntimeComposition }
	| { readonly worker: true; readonly runtime?: never };

export type RpcRuntimeHostReady = {
	readonly kind: "rpc";
	readonly bootstrap: CodingAgentBootstrap;
	readonly session: RuntimeHostSession;
	readonly observations: RuntimeObservationHubView;
	readonly capabilities: RpcSessionCapabilities;
} & RuntimeOwner;

export type RpcRuntimeHostPreparation =
	| RpcRuntimeHostExtensionIncompatible
	| RpcRuntimeHostSessionIncompatible
	| RpcRuntimeHostReady;

export type PrintRuntimeHostReady = {
	readonly kind: "print";
	readonly bootstrap: CodingAgentBootstrap;
	readonly session: RuntimeHostSession;
	readonly printSession: CliPrintSessionAdapter;
	/** 顶层受信调用在领取会话身份前已读完 stdin。 */
	readonly printOptions?: PrintModeOptions;
} & RuntimeOwner;

export type PrintRuntimeHostPreparation =
	| RpcRuntimeHostExtensionIncompatible
	| RpcRuntimeHostSessionIncompatible
	| PrintRuntimeHostReady;

export interface PrepareRuntimeHostOptions {
	readonly bootstrap: CodingAgentBootstrap;
	readonly conversationDir: string;
	readonly sessionCatalog: RuntimeSessionCatalog;
	/** 仅由嵌入宿主持有，不从 argv、设置或 RPC 帧构造。 */
	readonly durable?: {
		readonly runtime: CliDurableRuntime;
		readonly newSessions?: "kernel" | "durable";
		readonly workerOnly?: true;
	};
	readonly htmlExporter?: CodingAgentHtmlExportRuntime;
	readonly createSessionId?: () => string;
	readonly ownership?: FileConversationOwnershipManagerOptions;
	readonly createPluginRuntime?: CodingAgentRuntimeCompositionOptions["createPluginRuntime"];
}

export interface CreateImRuntimeHostOptions
	extends Omit<PrepareRuntimeHostOptions, "bootstrap">,
		CreateCliCodingAgentBootstrapOptions {}
