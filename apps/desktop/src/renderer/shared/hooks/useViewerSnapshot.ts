import { i18n } from "@shared/i18n";
import { waitForCommittedPaint } from "@shared/lib/committed-paint";
import { useCallback, useEffect, useState } from "react";
import type { SessionViewerSnapshot } from "../../../shared/history-window";

interface ViewerResult {
	file: string;
	attempt: number;
	snapshot?: SessionViewerSnapshot;
	/** 订阅替换时变更，向前补页时保持，不能用路径判断两个请求属于同一份快照。 */
	generation?: symbol;
	paging?: boolean;
	error?: string;
}

// 子会话可能先公布路径再创建文件。仅为这个短窗口重试，不轮询历史。
const FILE_RETRIES = [200, 500, 1000, 2000];

export function useViewerSnapshot(file: string | undefined, mode: "progressive" | "paged" = "progressive") {
	const [result, setResult] = useState<ViewerResult>();
	const [attempt, setAttempt] = useState(0);
	useEffect(() => {
		setResult(undefined);
		if (!file) return;
		const controller = new AbortController();
		const { signal } = controller;
		let timer: number | undefined;
		let unsubscribe: (() => void) | undefined;
		async function load(path: string, retry: number) {
			let receivedUpdate = false;
			let retired = false;
			try {
				// 先监听再读初始记录；消息与待办必须同时来自同一份快照。
				const dispose = await window.piSquare.session.subscribeViewer(path, (snapshot) => {
					if (signal.aborted || retired) return;
					receivedUpdate = true;
					if (snapshot.unavailable) {
						retired = true;
						unsubscribe?.();
						unsubscribe = undefined;
						setResult({ file: path, attempt, error: i18n.t("chat:sessionViewer.error.unavailable") });
						return;
					}
					setResult({ file: path, attempt, snapshot, generation: Symbol() });
				});
				if (signal.aborted || retired) return dispose();
				unsubscribe = dispose;
				const snapshot = await window.piSquare.session.openViewer(path);
				if (signal.aborted || receivedUpdate) return;
				setResult({ file: path, attempt, snapshot, generation: Symbol() });
			} catch (error) {
				if (signal.aborted || receivedUpdate) return;
				unsubscribe?.();
				unsubscribe = undefined;
				if (retry < FILE_RETRIES.length && /ENOENT|not found|no such file/i.test(String(error))) {
					timer = window.setTimeout(() => void load(path, retry + 1), FILE_RETRIES[retry]);
					return;
				}
				const message = path.toLowerCase().endsWith(".jsonl")
					? error instanceof Error
						? error.message
						: String(error)
					: i18n.t("chat:sessionViewer.error.unavailable");
				setResult({ file: path, attempt, error: message });
			}
		}
		void waitForCommittedPaint({ signal }).then(() => {
			if (!signal.aborted) void load(file, 0);
		});
		return () => {
			controller.abort();
			window.clearTimeout(timer);
			unsubscribe?.();
		};
	}, [file, attempt]);

	const current = result?.attempt === attempt && result.file === file ? result : undefined;
	const loadOlder = useCallback(() => {
		setResult((saved) =>
			saved === current && saved?.snapshot?.before && !saved.paging ? { ...saved, paging: true } : saved,
		);
	}, [current]);
	useEffect(() => {
		const snapshot = current?.snapshot;
		const before = snapshot?.before;
		if (!current || !snapshot || !before || (!current.paging && mode !== "progressive")) return;
		const controller = new AbortController();
		const { signal } = controller;
		// 既有活动面板没有翻页控件，按绘制节奏补齐；查看器只在明确翻页或导出时请求。
		void waitForCommittedPaint({ signal }).then(async () => {
			if (signal.aborted) return;
			try {
				const older = await window.piSquare.session.openViewer(current.file, { before });
				if (signal.aborted) return;
				if (older.unavailable || !older.history.length || older.before === before)
					throw new Error("Invalid history page");
				const merged = { ...snapshot, history: [...older.history, ...snapshot.history], before: older.before };
				setResult((saved) => (saved === current ? { ...saved, snapshot: merged, paging: false } : saved));
			} catch {
				// 换代或撤权后不能保留原正文，也不能改走另一种读取入口。
				if (!signal.aborted)
					setResult((saved) =>
						saved === current
							? {
									file: current.file,
									attempt,
									error: i18n.t("chat:sessionViewer.error.unavailable"),
								}
							: saved,
					);
			}
		});
		return () => controller.abort();
	}, [current, mode, attempt]);
	return {
		snapshot: current?.snapshot,
		generation: current?.generation,
		loadOlder,
		paging: !!current?.paging,
		loading: Boolean(file && !current),
		error: current?.error ?? null,
		retry: () => setAttempt((value) => value + 1),
	};
}
