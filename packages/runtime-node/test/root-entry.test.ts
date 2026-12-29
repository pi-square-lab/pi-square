import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import * as root from "../src/index.js";

it("根入口只保留通用进程身份能力，不发布旧会话仓储、锁和索引", () => {
	expect(root.readLocalProcessStartedAtMs(process.pid)).toBe(root.currentProcessStartedAtMs());
	expect(root.isLocalProcessAlive(-1)).toBe(false);
	for (const name of [
		"FileConversationRepository",
		"ConversationOwnershipConflictError",
		"ConversationStorageError",
		"CONVERSATION_STORAGE_ERROR_CODES",
		"InMemoryConversationRepository",
		"createFileConversationPersistence",
		"createInMemoryConversationPersistence",
		"FileConversationOwnershipManager",
		"FileConversationRuntimeSessionCatalog",
		"FileConversationRuntimeSessionFileHistoryReader",
		"createConversationSeedDraft",
		"publishConversationSeed",
		"resolveSessionIdFromPath",
		"resolveConversationFilePath",
		"readSessionHistoryInfo",
		"openIndexedHistory",
		"removeIndexedHistory",
		"migrateLegacySessionToV2",
		"parseLegacySessionDocumentSource",
	]) {
		expect(root).not.toHaveProperty(name);
	}
});

it("包清单保留受管入口，不再开放旧会话子路径", () => {
	const manifest: { exports: Record<string, unknown> } = JSON.parse(
		readFileSync(new URL("../package.json", import.meta.url), "utf8"),
	);
	expect(manifest.exports["./durable"]).toMatchObject({ import: "./dist/durable.js" });
	expect(Object.keys(manifest.exports).filter((key) => key.startsWith("./conversation"))).toEqual([]);
});
