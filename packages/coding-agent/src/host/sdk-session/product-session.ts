import type { RuntimeSessionCatalog } from "@pi-square/runtime-core";
import type { CodingAgentConversationPersistenceFactory } from "../../composition/contracts/index.js";
import type { CodingAgentProductBackendFactory } from "../../composition/turn/product-backend.js";
import type { CodingAgentSessionStorageTarget } from "../../public-api/sdk/sdk-create-contract.js";
import type { CodingAgentSdkSessionIdentityRuntime } from "./contracts/session-identity-runtime.js";
import { type CodingAgentSdkSessionFactoryOptions, createCodingAgentSdkSession } from "./runtime-factory.js";

export interface CreateCodingAgentProductSessionOptions {
	readonly storage: Exclude<CodingAgentSessionStorageTarget, { kind: "memory" }>;
	/** 每个 SDK 实例独占同一组产品后端与会话视图，包括后续的 new/switch。 */
	readonly product: {
		readonly createBackend: CodingAgentProductBackendFactory;
		readonly createConversationPersistence: CodingAgentConversationPersistenceFactory;
	};
	/** 受信宿主按当前许可分配 ID、解析路径；拒绝续接时 resolveSessionId 返回 undefined。 */
	readonly directory: Pick<
		CodingAgentSdkSessionIdentityRuntime,
		"createSessionId" | "resolveSessionId" | "resolveSessionPath"
	> & {
		readonly catalog: RuntimeSessionCatalog;
	};
	readonly composition: Omit<
		CodingAgentSdkSessionFactoryOptions["composition"],
		"conversationOwnershipManager" | "runtimeHostRetrySettings" | "enableSubagents" | "streamFn"
	> & { readonly cwd: string };
}

/** 受信嵌入入口不装配 Node 零配置宿主的重试、直接 Bash、JSONL 初始化或默认目录。 */
export async function createCodingAgentProductSession(
	options: CreateCodingAgentProductSessionOptions,
	onSessionClosed?: () => void,
) {
	if (!options?.product || !options.storage || !options.composition || !options.directory?.catalog)
		throw new Error("A complete SDK product binding is required");
	const { product, directory, composition, storage } = options;
	const { createBackend, createConversationPersistence } = product;
	if (typeof createBackend !== "function" || typeof createConversationPersistence !== "function") {
		throw new Error("A complete SDK product binding is required");
	}
	if (storage.kind !== "file-resume" && storage.kind !== "file-create") throw new Error("Invalid SDK product storage");
	const { conversationDir } = storage;
	if (!conversationDir?.trim() || !composition.cwd.trim()) throw new Error("Missing SDK product root");
	const resolveSessionId = (root: string, path: string) => {
		if (!path || path.trim() !== path || path.toLowerCase().endsWith(".jsonl"))
			throw new Error("Invalid SDK product session path");
		const id = directory.resolveSessionId(root, path);
		if (!id || directory.resolveSessionPath(root, id) !== path) {
			throw new Error("Invalid SDK product session path");
		}
		return id;
	};
	const createSessionId = (id = directory.createSessionId()) => {
		// 即使嵌入方指定了 ID，也必须能从目录反查到同一份新建授权。
		if (resolveSessionId(conversationDir, directory.resolveSessionPath(conversationDir, id)) !== id)
			throw new Error("Invalid SDK product session path");
		return id;
	};
	const identityRuntime: CodingAgentSdkSessionIdentityRuntime = {
		resolveStorage() {
			const sessionId =
				storage.kind === "file-resume"
					? resolveSessionId(conversationDir, storage.sessionPath)
					: createSessionId(storage.sessionId);
			return {
				operation: storage.kind === "file-resume" ? "resume" : "create",
				sessionId,
				conversationDir,
				createConversationPersistence,
			};
		},
		resolveDefaultCwd: () => composition.cwd,
		createSessionCatalog: () => directory.catalog,
		createSessionId,
		resolveSessionId,
		resolveSessionPath: (root, id) => directory.resolveSessionPath(root, id),
	};
	return createCodingAgentSdkSession(
		{
			storage,
			identityRuntime,
			onSessionClosed,
			composition,
			transitionLifecycle: {
				async before({ kind, targetSessionPath }) {
					// 在打断旧轮前预核所有权；打开时仍复核，不能把预检查当作租约。
					if (kind === "resume") {
						if (
							!targetSessionPath ||
							targetSessionPath.toLowerCase().endsWith(".jsonl") ||
							!(await directory.catalog.ownsSession(targetSessionPath))
						)
							throw new Error("Invalid SDK product session path");
						resolveSessionId(conversationDir, targetSessionPath);
					}
					return undefined;
				},
			},
			session: {
				cwd: composition.cwd,
				scenario: composition.scenario,
				executionMode: "sandbox",
				enableBackgroundTasks: false,
			},
		},
		createBackend,
	);
}
