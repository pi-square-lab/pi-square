import type { DurableCatalogRow } from "./index.js";

export { fitsHistoryPage } from "./history-page.js";

/** 未交锁的族仍需参与路径归属与 ID 排他，不能暴露旧授权下的正文预览。 */
export function ownershipRow(row: DurableCatalogRow): DurableCatalogRow {
	const { id, familyId, familyPath, path, cwd, agentId, modifiedAt } = row;
	return { id, familyId, familyPath, path, cwd, agentId, modifiedAt, firstMessage: "" };
}
