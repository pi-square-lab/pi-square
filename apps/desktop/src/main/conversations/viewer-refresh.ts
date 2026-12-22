import type { SessionViewerSnapshot } from "../../shared/history-window.js";

/** 文件写入与受管提交都只作失效提示，不让慢快照覆盖较新的结果。 */
export function viewerRefresh(
	read: () => Promise<SessionViewerSnapshot | undefined>,
	send: (snapshot: SessionViewerSnapshot) => void,
	onError: (error: unknown) => void,
) {
	let timer: NodeJS.Timeout | undefined;
	let reading = false;
	let dirty = false;
	let closed = false;
	async function refresh() {
		timer = undefined;
		reading = true;
		dirty = false;
		try {
			const snapshot = await read();
			if (snapshot && !closed) send(snapshot);
		} catch (error) {
			if (!closed) onError(error);
		} finally {
			reading = false;
			if (dirty) schedule();
		}
	}
	function schedule() {
		if (closed) return;
		dirty = true;
		if (!reading && !timer) timer = setTimeout(refresh, 80);
	}
	return {
		schedule,
		close() {
			closed = true;
			clearTimeout(timer);
		},
	};
}
