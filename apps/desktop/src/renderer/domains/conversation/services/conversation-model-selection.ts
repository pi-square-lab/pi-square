import {
	openingHandoffAtom,
	pendingSessionOpenAtom,
	reasoningByModelAtom,
	recalledModelAtom,
	selectedModelAtom,
} from "@shared/store/atoms";
import { getDefaultStore } from "jotai";

export function captureSendModel(hasOverride: boolean) {
	const store = getDefaultStore();
	const recalledModel = hasOverride ? undefined : store.get(recalledModelAtom);
	const selectedModel = recalledModel?.modelKey ?? store.get(selectedModelAtom);
	// 续接预览可立即提交。尚未读回目标模型时，不能把旧会话的选择随暂存消息发出。
	const opening = store.get(openingHandoffAtom);
	if (
		opening &&
		!recalledModel &&
		opening.sessionPath === store.get(pendingSessionOpenAtom)?.sessionPath &&
		opening.sourceModel === selectedModel
	) {
		return { selectedModel: null, reasoning: undefined, recalledModel: undefined };
	}
	const reasoning = recalledModel ? recalledModel.reasoning : readConversationModelSelection(selectedModel)?.reasoning;
	return { selectedModel, reasoning, recalledModel };
}

export function readConversationModelSelection(modelKey: string | null) {
	if (!modelKey) return undefined;
	const reasoning = getDefaultStore().get(reasoningByModelAtom)[modelKey];
	return { modelKey, ...(reasoning ? { reasoning } : {}) };
}
