import { channel } from "node:diagnostics_channel";

/** 主进程只有一份受管 Runtime。统计本进程的控制事件，不按会话或请求建表。 */
export function collectDurableControlSummary() {
	const audit = channel("tengen.runtime-node.durable");
	const counts = {
		created: 0,
		resumed: 0,
		pausedResumes: 0,
		maxQueuedOnResume: 0,
		creationBlocked: 0,
		recoveryBlocked: 0,
		occupied: 0,
		capacity: 0,
		ready: 0,
		lost: 0,
		handshake_failed: 0,
		restart: 0,
		circuit_open: 0,
		receipt_pending: 0,
		receipt_confirmed: 0,
		stream_gap: 0,
		event_dropped: 0,
		reply_dropped: 0,
	};
	function count(record: unknown) {
		if (
			!record ||
			typeof record !== "object" ||
			!("version" in record) ||
			record.version !== 1 ||
			!("event" in record)
		)
			return;
		switch (record.event) {
			case "opened":
				if (!("mode" in record)) return;
				if (record.mode === "create") counts.created++;
				if (record.mode === "resume") {
					counts.resumed++;
					if ("paused" in record && record.paused === true) counts.pausedResumes++;
					if ("queued" in record && typeof record.queued === "number" && Number.isSafeInteger(record.queued))
						counts.maxQueuedOnResume = Math.max(counts.maxQueuedOnResume, record.queued);
				}
				break;
			case "open_blocked":
				if (!("mode" in record)) return;
				if (record.mode === "create") counts.creationBlocked++;
				else if (record.mode === "resume") counts.recoveryBlocked++;
				else return;
				if ("reason" in record && (record.reason === "occupied" || record.reason === "capacity"))
					counts[record.reason]++;
				break;
			case "ready":
			case "lost":
			case "handshake_failed":
			case "restart":
			case "circuit_open":
			case "receipt_pending":
			case "receipt_confirmed":
			case "stream_gap":
			case "event_dropped":
			case "reply_dropped":
				counts[record.event]++;
		}
	}
	audit.subscribe(count);
	return () => {
		audit.unsubscribe(count);
		return { backend: "durable", version: 1, ...counts };
	};
}
