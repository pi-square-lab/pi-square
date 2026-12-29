import { channel } from "node:diagnostics_channel";
import type { DurableDirectoryOptions } from "@pi-square/runtime-node/durable";

const audit = channel("pi-square.runtime-node.durable");

// 物理路径仅用于混合目录判断归属，不写入诊断。
export const reportDirectoryProblem: NonNullable<DurableDirectoryOptions["onUnavailable"]> = ({ reason }) => {
	audit.publish({ version: 1, event: "directory_unavailable", reason });
};

// Desktop 的原生路径重开由原目录后端直接装配，不经过混合目录的新建选路。
export function reportKernelResume() {
	audit.publish({ version: 1, event: "kernel_assembled", mode: "resume" });
}

/** 主进程只有一份受管 Runtime。统计本进程的控制事件，不按会话或请求建表。 */
export function collectDurableControlSummary() {
	const fields = [
		"native",
		"legacyV1",
		"legacyV2",
		"legacyV3",
		"legacyOther",
		"durableRoots",
		"durableBranches",
	] as const;
	let inventory: Record<string, number> | null | undefined;
	const counts = {
		created: 0,
		resumed: 0,
		kernelCreated: 0,
		kernelResumed: 0,
		legacyImported: 0,
		legacyReused: 0,
		legacyIncompatible: 0,
		pausedResumes: 0,
		maxQueuedOnResume: 0,
		creationBlocked: 0,
		recoveryBlocked: 0,
		occupied: 0,
		capacity: 0,
		directoryBusy: 0,
		directoryInvalid: 0,
		directoryCapacity: 0,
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
			case "directory_inventory": {
				if (!("complete" in record)) return;
				if (record.complete === false) {
					inventory = null;
					return;
				}
				if (record.complete !== true) return;
				const next: Record<string, number> = {};
				for (const key of fields) {
					const n: unknown = Reflect.get(record, key);
					if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) return;
					next[key] = n;
				}
				inventory = next;
				break;
			}
			case "kernel_assembled":
				if (!("mode" in record)) return;
				if (record.mode === "create") counts.kernelCreated++;
				if (record.mode === "resume") counts.kernelResumed++;
				break;
			case "legacy_import":
				if (!("result" in record)) return;
				if (record.result === "created") counts.legacyImported++;
				if (record.result === "reused") counts.legacyReused++;
				if (record.result === "incompatible") counts.legacyIncompatible++;
				break;
			case "directory_unavailable":
				if (!("reason" in record)) return;
				if (record.reason === "busy") counts.directoryBusy++;
				if (record.reason === "invalid") counts.directoryInvalid++;
				if (record.reason === "capacity") counts.directoryCapacity++;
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
		return { backend: "durable", version: 1, ...counts, ...(inventory !== undefined && { inventory }) };
	};
}
