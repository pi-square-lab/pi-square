import type { TextBlockViewProps } from "@pi-square-lab/theme-ui/chat";

export type RendererMarkdownModel = Pick<
	TextBlockViewProps,
	"host" | "theme" | "labels" | "getFileIconClass" | "onOpenFile" | "onRevealFile" | "onOpenUrl"
>;
