import { getDocsMessages, type DocsLanguage } from "./i18n";

export function buildPageActionLinks({ markdownUrl, language = "zh" }: { markdownUrl: string; language?: DocsLanguage }) {
	return [
		{
			id: "markdown",
			href: markdownUrl,
			label: getDocsMessages(language).viewMarkdown,
			external: false,
		},
	];
}
