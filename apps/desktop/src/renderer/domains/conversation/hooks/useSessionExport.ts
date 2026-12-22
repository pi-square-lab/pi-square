import type { ChatConversationItem, PendingSessionOpen } from "@shared/store/atoms";
import { useCallback, useLayoutEffect, useRef, useState } from "react";

interface ExportSource {
	path: string;
	generation?: number;
	runtimeId?: string;
	opening?: PendingSessionOpen;
	title: string;
	messages: readonly ChatConversationItem[];
	ready: boolean;
	busy?: boolean;
}

/** 预览期间只记住打开目标，不将可能残缺的消息交给 HTML 导出。 */
export function useSessionExport(source: ExportSource | undefined) {
	const [pending, setPending] = useState<ExportSource>();
	const current = useRef(source);
	const { path, generation, runtimeId, opening } = source ?? {};
	// 导入旧 JSONL 时选择的文件与 Runtime 接管的规范路径不同，只在本次打开交接时接受。
	const importing =
		pending?.opening &&
		!opening &&
		pending.path.toLowerCase().endsWith(".jsonl") &&
		path?.toLowerCase().endsWith(".conversation.jsonl");
	const exporting = Boolean(
		pending &&
			source &&
			pending.generation === generation &&
			(pending.path === path || importing) &&
			(opening ? pending.opening === opening : pending.opening || pending.runtimeId === runtimeId),
	);
	const exportRequest = exporting && pending?.ready ? pending : undefined;

	// 标题栏是跨组件的常驻操作。只读最近一次已提交的输入，不因消息增量反复注册。
	useLayoutEffect(() => {
		current.current = source;
		if (!pending) return;
		if (!exporting || !source) {
			setPending(undefined);
		} else if (!pending.ready && !source.opening) {
			if (source.busy || (source.ready && !source.messages.length)) setPending(undefined);
			else if (source.ready || pending.opening) setPending(source);
		}
	}, [exporting, pending, source]);

	const openExport = useCallback(() => {
		const input = current.current;
		if (
			!input?.messages.length ||
			input.busy ||
			input.path !== path ||
			input.generation !== generation ||
			input.runtimeId !== runtimeId ||
			input.opening !== opening
		)
			return;
		setPending((previous) => previous ?? input);
	}, [path, generation, runtimeId, opening]);
	const finishExport = useCallback(() => {
		setPending((previous) => (previous === exportRequest ? undefined : previous));
	}, [exportRequest]);
	return { exporting, exportRequest, openExport, finishExport };
}
