import {
	modelSupportsImagesAtom,
	reasoningByModelAtom,
	recalledModelAtom,
	selectedModelAtom,
} from "@shared/store/atoms";
import { getDefaultStore } from "jotai";

export function captureSendModel(hasOverride: boolean) {
	const store = getDefaultStore();
	const recalledModel = hasOverride ? undefined : store.get(recalledModelAtom);
	const selectedModel = recalledModel?.modelKey ?? store.get(selectedModelAtom);
	const reasoning = recalledModel ? recalledModel.reasoning : readConversationModelSelection(selectedModel)?.reasoning;
	return { selectedModel, reasoning, recalledModel, modelSupportsImages: store.get(modelSupportsImagesAtom) };
}

export function readConversationModelSelection(modelKey: string | null) {
	if (!modelKey) return undefined;
	const reasoning = getDefaultStore().get(reasoningByModelAtom)[modelKey];
	return { modelKey, ...(reasoning ? { reasoning } : {}) };
}
