import type { ConversationDocument } from "@pi-square/runtime-core";
import { APP_NAME } from "../identity.js";
import type { CodingAgentHtmlExportRuntime, HtmlExportFileWriter, HtmlExportOptions } from "./contracts.js";
import { projectConversationHtmlExportDocument } from "./export-document.js";
import type { HtmlDocumentRenderer } from "./html-renderer.js";

export interface DefaultCodingAgentHtmlExportRuntimeOptions {
	readonly renderer: HtmlDocumentRenderer;
	readonly writer: HtmlExportFileWriter;
}

export class DefaultCodingAgentHtmlExportRuntime implements CodingAgentHtmlExportRuntime {
	constructor(private readonly options: DefaultCodingAgentHtmlExportRuntimeOptions) {}

	async exportConversation(
		document: ConversationDocument,
		sessionFile: string,
		options?: HtmlExportOptions | string,
	): Promise<string> {
		const resolved = resolveOptions(options);
		const exportDocument = projectConversationHtmlExportDocument(document, resolved);
		const outputPath =
			resolved.outputPath ?? `${APP_NAME}-session-${fileStem(sessionFile, ".conversation.jsonl")}.html`;
		this.options.writer.write(outputPath, this.options.renderer.render(exportDocument, resolved.themeName));
		return outputPath;
	}
}

function fileStem(path: string, suffix: string): string {
	const name = path.split(/[\\/]/).at(-1) ?? path;
	return name.endsWith(suffix) ? name.slice(0, -suffix.length) : name;
}

function resolveOptions(options: HtmlExportOptions | string | undefined): HtmlExportOptions {
	return typeof options === "string" ? { outputPath: options } : (options ?? {});
}
