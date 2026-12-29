import { useViewerSnapshot } from "@shared/hooks/useViewerSnapshot";
import {
	activityPanelOpenAtom,
	type ChatConversationItem,
	closeInlineFilePreviewAtom,
	defaultImConversationCwdAtom,
	inlineFilePreviewContextReadonlyAtom,
	knowledgeProcessingCwdAtom,
} from "@shared/store/atoms";
import type { TodoItem } from "@shared/store/todo-atoms";
import { useParams } from "@tanstack/react-router";
import { useAtom, useAtomValue, useSetAtom } from "jotai";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { fullHistoryToChat } from "../services/chat-service";
import { useSessionExport } from "./useSessionExport";

/**
 * 判断 filePath 是否位于 dir 目录之下，分隔符无关（Windows 上 session path 用反斜杠、
 * 手动拼 `dir + "/"` 前缀会因 `\` vs `/` 匹配失败，导致 KB/IM 面板判定为 false）。
 */
function isPathUnderDir(filePath: string, dir: string): boolean {
	if (!filePath || !dir) return false;
	const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
	return `${norm(filePath)}/`.startsWith(`${norm(dir)}/`);
}

export interface SessionViewerPageModel {
	path: string;
	error: string | null;
	messages: ChatConversationItem[];
	todoItems?: readonly TodoItem[];
	exportRequest?: { title: string; messages: readonly ChatConversationItem[] };
	isKnowledge: boolean;
	isIm: boolean;
	imCwd: string;
	kbCwd: string;
	panelOpen: boolean;
	emptyPathLabel: string;
	errorPrefix: string;
	onStartExport: () => void;
	exporting: boolean;
	paging: boolean;
	loadOlder?: () => void;
	onTogglePanel: () => void;
	onExportFinished: () => void;
}

export function useSessionViewerPageModel(): SessionViewerPageModel {
	const { t } = useTranslation("chat");
	const params = useParams({ strict: false }) as { path?: string };
	const encodedPath = params.path as string | undefined;
	const path = encodedPath ? decodeURIComponent(encodedPath) : "";

	const { snapshot, generation, error, paging, loadOlder } = useViewerSnapshot(path, "paged");
	const [preparing, setPreparing] = useState<symbol>();
	const messages = useMemo(() => (snapshot ? fullHistoryToChat(snapshot.history) : []), [snapshot]);
	const imCwd = useAtomValue(defaultImConversationCwdAtom);
	const kbCwd = useAtomValue(knowledgeProcessingCwdAtom);
	const [panelOpen, setPanelOpen] = useAtom(activityPanelOpenAtom);
	const inlinePreviewCtx = useAtomValue(inlineFilePreviewContextReadonlyAtom);
	const inlinePreviewActive = inlinePreviewCtx !== null;
	const closeInlinePreview = useSetAtom(closeInlineFilePreviewAtom);
	const isIm = useMemo(() => isPathUnderDir(path, imCwd), [path, imCwd]);
	const exportTitle = useMemo(() => {
		const fileName = path.split(/[\\/]/).at(-1) ?? t("sessionViewer.export.defaultTitle");
		return fileName.replace(/\.jsonl$/i, "");
	}, [path, t]);
	const { exporting, exportRequest, openExport, finishExport } = useSessionExport(
		snapshot ? { path, title: exportTitle, messages, ready: !snapshot.before } : undefined,
	);
	// 只补齐点击时那份快照。完成后再冻结导出内容；期间更新、换页或撤权都取消原请求。
	const onStartExport = useCallback(() => {
		if (snapshot?.before) setPreparing(generation);
		else openExport();
	}, [snapshot, generation, openExport]);
	useEffect(() => {
		if (!preparing) return;
		if (generation !== preparing) setPreparing(undefined);
		else if (snapshot?.before) {
			if (!paging) loadOlder();
		} else {
			setPreparing(undefined);
			openExport();
		}
	}, [generation, preparing, snapshot, paging, loadOlder, openExport]);
	const isKnowledge = useMemo(() => isPathUnderDir(path, kbCwd), [path, kbCwd]);

	const handleTogglePanel = useCallback(() => {
		if (inlinePreviewActive) {
			closeInlinePreview();
			setPanelOpen(false);
			return;
		}
		setPanelOpen((o) => !o);
	}, [inlinePreviewActive, closeInlinePreview, setPanelOpen]);

	return {
		path,
		error,
		messages,
		todoItems: snapshot?.todoItems,
		exportRequest,
		isKnowledge,
		isIm,
		imCwd: imCwd || "",
		kbCwd: kbCwd || "",
		panelOpen,
		emptyPathLabel: t("sessionViewer.emptyState.noPath"),
		errorPrefix: t("sessionViewer.error.loadPrefix"),
		onStartExport,
		exporting: exporting || !!preparing,
		paging,
		loadOlder: snapshot?.before ? loadOlder : undefined,
		onTogglePanel: handleTogglePanel,
		onExportFinished: finishExport,
	};
}
