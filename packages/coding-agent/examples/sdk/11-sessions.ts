import {
	type CreateCodingAgentSessionOptions,
	createCodingAgentSession,
	createCodingAgentSessionCatalog,
} from "@pi-square/coding-agent/sdk";

/** 只查询当前绑定的目录，不打开会话。可调用返回值的 list() 或 findRecent()。 */
export function sessionCatalog({ composition, storage, directory }: CreateCodingAgentSessionOptions) {
	return createCodingAgentSessionCatalog({
		cwd: composition.cwd,
		conversationDir: storage.conversationDir,
		directory,
	});
}

/** 用户选定会话后，由宿主重新核实并提供完整恢复绑定，不从目录摘要拼接路径。 */
export async function resumeSession(options: CreateCodingAgentSessionOptions) {
	if (options.storage.kind !== "file-resume") throw new Error("需要已授权的会话恢复绑定");
	const { session } = await createCodingAgentSession(options);
	try {
		return { sessionId: session.sessionId, lastAssistantText: session.getLastAssistantText() };
	} finally {
		await session.close();
	}
}
