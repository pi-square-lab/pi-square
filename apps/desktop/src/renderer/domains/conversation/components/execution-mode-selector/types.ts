import type { ExecutionModeOptionView, ExecutionModeSelectorViewProps } from "@pi-square-lab/theme-ui/chat";

export type { ExecutionModeOptionView as ExecutionModeOptionModel, ExecutionModeSelectorViewProps };

/** 说明入口独立于菜单的 disabled 状态，流式禁用或远程只读不代表本机受管。 */
export interface InputBarExecutionModeModel extends ExecutionModeSelectorViewProps {
	readonly sandboxInfo?: {
		readonly description: string;
		readonly unavailable?: { readonly reason: string; readonly impact: string };
	};
}
