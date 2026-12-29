import { atom } from "jotai";

/** 仅由用户在设置页主动打开接入说明。 */
export type MagpieHandoverDialogState = { readonly reason: "guide" };

export const magpieHandoverDialogAtom = atom<MagpieHandoverDialogState | null>(null);
