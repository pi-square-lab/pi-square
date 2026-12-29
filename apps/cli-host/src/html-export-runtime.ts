import { getExportTemplateDir } from "@pi-square/coding-agent/config";
import { createCodingAgentHtmlExportRuntime } from "@pi-square/coding-agent/export-html";
import { parseCodingAgentHistoricalSessionDocument } from "@pi-square/coding-agent/historical-sessions";
import { createNodeHtmlExportFileAdapters, nodeSyncTextFileSource } from "@pi-square/runtime-node/host";

export function createCliCodingAgentHtmlExportRuntime() {
	return createCodingAgentHtmlExportRuntime(
		createNodeHtmlExportFileAdapters({
			templateDirectory: getExportTemplateDir(),
			readLegacySession: (path) => parseCodingAgentHistoricalSessionDocument(nodeSyncTextFileSource.read(path)),
		}),
	);
}
