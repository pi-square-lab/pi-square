import type { ConversationScenario } from "@pi-square-lab/plugin-sdk";
import {
	type ContextUsageData,
	contextUsageAtom,
	lastTurnUsageAtom,
	modelSupportsImagesAtom,
	type SessionExecutionMode,
	selectedModelAtom,
	sessionExecutionModeAtom,
	type TurnUsageData,
} from "@shared/store/chat-atoms";
import { activeToolNamesAtom, currentScenarioAtom } from "@shared/store/plugin-atoms";
import { atom } from "jotai";

export interface SessionHydrationState {
	activeToolNames: readonly string[];
	contextUsage: ContextUsageData;
	/** 受管会话权限由准入决定，不回写用户全局偏好。 */
	executionMode?: SessionExecutionMode;
	lastTurnUsage: TurnUsageData | null;
	modelSupportsImages: boolean;
	scenario: ConversationScenario;
	selectedModel?: string;
}

/** Commit one Runtime snapshot as one Jotai transaction. */
export const applySessionHydrationStateAtom = atom(null, (_get, set, state: SessionHydrationState) => {
	set(contextUsageAtom, state.contextUsage);
	set(modelSupportsImagesAtom, state.modelSupportsImages);
	if (state.executionMode !== undefined) set(sessionExecutionModeAtom, state.executionMode);
	set(activeToolNamesAtom, new Set(state.activeToolNames));
	set(currentScenarioAtom, state.scenario);
	set(lastTurnUsageAtom, state.lastTurnUsage);
	if (state.selectedModel !== undefined) set(selectedModelAtom, state.selectedModel);
});
