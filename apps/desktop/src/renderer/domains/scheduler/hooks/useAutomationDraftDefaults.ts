import { defaultConversationCwdAtom } from "@shared/store/atoms";
import { useAtomValue } from "jotai";
import { useMemo } from "react";
import type { AutomationDraftDefaults } from "../automation-draft";

export function useAutomationDraftDefaults(): AutomationDraftDefaults {
	const conversationCwd = useAtomValue(defaultConversationCwdAtom);
	return useMemo(() => ({ conversationCwd, now: Date.now() }), [conversationCwd]);
}
