import { describe, expect, it } from "vitest";
import * as conversation from "../src/conversation/index.js";
import * as root from "../src/index.js";

describe("runtime-storage 公共合同", () => {
	it("两个入口共享命令校验和保留原始原因的存储错误", () => {
		expect(root.ConversationDocumentCommandSchema).toBe(conversation.ConversationDocumentCommandSchema);
		expect(root.isConversationDocumentCommand({ type: "session.name.set", name: "会话" })).toBe(true);
		const cause = new Error("revision changed");
		const error = new root.ConversationStorageError(
			root.CONVERSATION_STORAGE_ERROR_CODES.DOCUMENT_VERSION_CONFLICT,
			"stale",
			{ cause },
		);
		expect(error).toBeInstanceOf(conversation.ConversationStorageError);
		expect(error).toMatchObject({ code: "conversation_document_version_conflict", cause });
	});

	it("不公开旧文件格式、适配器、文件锁或迁移入口", () => {
		for (const api of [conversation, root]) {
			for (const retired of [
				"FileConversationRepository",
				"InMemoryConversationRepository",
				"migrateLegacySessionToV2",
				"parseLegacySessionDocument",
				"analyzeLegacySessionImport",
				"ConversationOwnershipConflictError",
				"CONVERSATION_SCHEMA_VERSION",
				"LEGACY_CONVERSATION_SCHEMA_VERSION",
				"ConversationFileHeaderSchema",
				"readConversationEventRecord",
				"ConversationDocumentOperationRecordSchema",
				"ConversationSeedRecordSchema",
				"ConversationContinuationSeedRecordSchema",
				"ConversationImportSeedRecordSchema",
				"ConversationSnapshotRecordSchema",
				"AuthStorage",
				"SessionManager",
				"SettingsManager",
			])
				expect(api).not.toHaveProperty(retired);
		}
	});
});
