import { waitForCommittedPaint } from "@shared/lib/committed-paint";
import {
	activeInputDraftKeyAtom,
	activeSessionAtom,
	backgroundTasksBySessionAtom,
	confirmDialogAtom,
	goalStateBySessionAtom,
	isCompactingAtom,
	isConversationBusyAtom,
	isSubagentActive,
	openingHandoffAtom,
	openSessionFnRef,
	pendingSessionCreationAtom,
	pendingSessionOpenAtom,
	persistSessionInputDraft,
	planModeStateBySessionAtom,
	selectedModelAtom,
	sessionInputDraftMapAtom,
	showToast,
	subagentsBySessionAtom,
} from "@shared/store/atoms";
import { messageQueueBySessionAtom } from "@shared/store/message-queue-atoms";
import type { HeaderActionBarItem } from "@tengen-agent/theme-ui/chat";
import { atom, useAtomValue, useStore } from "jotai";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { getOpenSessionToken } from "../services/chat-service";
import { composerDraftChangedSince, composerDraftSnapshot } from "../services/queue-recall";

const sourceAtom = atom((get) => {
	const session = get(activeSessionAtom);
	return session?.handoffAvailable ? session : null;
});

const blockedAtom = atom((get) => {
	const source = get(sourceAtom);
	if (!source) return true;
	const { runtimeId } = source;
	return Boolean(
		get(isConversationBusyAtom) ||
		get(isCompactingAtom) ||
		get(pendingSessionCreationAtom) ||
		get(pendingSessionOpenAtom) ||
		get(messageQueueBySessionAtom).get(runtimeId)?.length ||
		get(goalStateBySessionAtom)[runtimeId]?.status === "active" ||
		get(planModeStateBySessionAtom)[runtimeId]?.plan?.status === "pending-review" ||
		get(backgroundTasksBySessionAtom).get(runtimeId)?.some((task) => task.status === "running" || task.status === "unconfirmed") ||
		get(subagentsBySessionAtom).get(runtimeId)?.some((task) => isSubagentActive(task.status) || task.queuedCount)
	);
});

/** 只在新路径保存可编辑草稿，不借用新建页草稿或首发回调。 */
async function openHandoff(store: ReturnType<typeof useStore>, cwd: string, sessionPath: string, text: string) {
	const open = openSessionFnRef.current;
	if (!open || !sessionPath || store.get(sessionInputDraftMapAtom)[sessionPath]) {
		throw new Error("Invalid handoff destination");
	}
	persistSessionInputDraft(sessionPath, { text, segments: [{ kind: "text", text }], appshot: null });
	const opening = { sessionPath, sourceModel: store.get(selectedModelAtom) };
	store.set(openingHandoffAtom, opening);
	try {
		await open(cwd, sessionPath, "sandbox");
	} finally {
		if (store.get(openingHandoffAtom) === opening) store.set(openingHandoffAtom, null);
	}
}

export function useSessionHandoff(): HeaderActionBarItem | undefined {
	const { t } = useTranslation("chat");
	const store = useStore();
	const source = useAtomValue(sourceAtom);
	const blocked = useAtomValue(blockedAtom);
	const generation = getOpenSessionToken();
	const [creating, setCreating] = useState(false);
	const pending = useRef(false);
	const mounted = useRef(false);
	useLayoutEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
		};
	}, []);

	return useMemo(() => {
		if (!source) return;
		// 顶栏和确认框可能比原会话活得更久。同路径重开也不能沿用上一次的确认。
		const current = () =>
			mounted.current && generation === getOpenSessionToken() && store.get(sourceAtom) === source;
		const confirm = () => {
			if (!current() || store.get(blockedAtom) || pending.current || store.get(confirmDialogAtom)) return;
			const draft = composerDraftSnapshot(store);
			const unchanged = () =>
				current() && !store.get(blockedAtom) && store.get(activeInputDraftKeyAtom) === source.sessionPath &&
				!composerDraftChangedSince(draft, store);
			let consumed = false;
			store.set(confirmDialogAtom, {
				title: t("chatView.handoff.confirmTitle"),
				message: t("chatView.handoff.confirmBody"),
				confirmLabel: t("chatView.handoff.confirm"),
				cancelLabel: t("chatView.handoff.cancel"),
				onCancel: () => {
					consumed = true;
				},
				onConfirm: async () => {
					if (consumed || pending.current || !unchanged()) return;
					consumed = true;
					pending.current = true;
					setCreating(true);
					try {
						await waitForCommittedPaint();
						if (!unchanged()) return;
						const { cwd, sessionPath, text } = await window.tengen.session.createHandoff(source.runtimeId);
						if (!unchanged()) return;
						if (cwd !== source.cwd || sessionPath === source.sessionPath) throw new Error("Invalid handoff target");
						await openHandoff(store, cwd, sessionPath, text);
					} catch (error) {
						if (current()) showToast({ variant: "error", message: t("chatView.handoff.failed") });
						console.error("[SessionHandoff] failed", error instanceof Error ? error.name : "unknown");
					} finally {
						pending.current = false;
						if (mounted.current) setCreating(false);
					}
				},
			});
		};
		return {
			key: "builtin:handoff",
			title: t("chatView.handoff.title"),
			disabled: blocked || creating,
			icon: <span className={creating ? "icon-[solar--refresh-linear] animate-spin" : "icon-[solar--forward-2-linear]"} />,
			behavior: { type: "click" as const, onClick: confirm },
		};
	}, [blocked, creating, generation, source, store, t]);
}
