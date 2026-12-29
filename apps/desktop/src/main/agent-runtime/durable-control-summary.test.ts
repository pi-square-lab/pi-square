import { channel } from "node:diagnostics_channel";
import { expect, it } from "vitest";
import { collectDurableControlSummary, reportDirectoryProblem } from "./durable-control-summary.js";

it("按本次启动聚合恢复和收据，不从通道转存明细或未知字段", () => {
	const audit = channel("pi-square.runtime-node.durable");
	const finish = collectDurableControlSummary();
	for (const reason of ["busy", "invalid", "capacity"] as const)
		reportDirectoryProblem({ familyPath: "private-marker", reason });
	for (const record of [
		{ event: "opened", mode: "resume", queued: 3, paused: true },
		{ event: "opened", mode: "resume", queued: 0, paused: false },
		{ event: "open_blocked", mode: "resume", reason: "occupied" },
		{ event: "open_blocked", mode: "create", reason: "capacity" },
		{ event: "kernel_assembled", mode: "create" },
		{ event: "kernel_assembled", mode: "resume" },
		{ event: "kernel_assembled", mode: "other" },
		{ event: "legacy_import", result: "created" },
		{ event: "legacy_import", result: "reused" },
		{ event: "legacy_import", result: "incompatible" },
		{ event: "legacy_import", result: "other" },
		{ event: "receipt_pending" },
		{ event: "receipt_confirmed" },
		{ event: "lost" },
		{ event: "restart" },
		{ event: "reply_dropped" },
		{ event: "event_dropped" },
		{ event: "stream_gap" },
		{ event: "created" },
		{ event: "private-marker" },
	])
		audit.publish({ version: 1, ...record, path: "private-marker", error: "private-marker" });
	audit.publish({ version: 2, event: "lost" });
	const summary = finish();
	expect(audit.hasSubscribers).toBe(false);
	expect(summary).toMatchObject({
		created: 0,
		resumed: 2,
		pausedResumes: 1,
		maxQueuedOnResume: 3,
		directoryBusy: 1,
		directoryInvalid: 1,
		directoryCapacity: 1,
		recoveryBlocked: 1,
		creationBlocked: 1,
		occupied: 1,
		capacity: 1,
		receipt_pending: 1,
		receipt_confirmed: 1,
		lost: 1,
		restart: 1,
		reply_dropped: 1,
		event_dropped: 1,
		stream_gap: 1,
	});
	expect(JSON.stringify(summary)).not.toContain("private-marker");
	expect(summary).not.toHaveProperty("inventory");
	expect(Object.keys(summary).filter((key) => /^(kernel|legacy)/.test(key))).toEqual([]);
});

it("只保留最后一次列表的固定计数，目录不完整时清除旧数字", () => {
	const audit = channel("pi-square.runtime-node.durable");
	const finish = collectDurableControlSummary();
	const counts = {
		durableRoots: 1,
		durableBranches: 3,
	};
	const first = {
		version: 1,
		event: "directory_inventory",
		complete: true,
		...counts,
		native: 7,
		path: "private-marker",
	};
	audit.publish({ ...first, durableRoots: 9 });
	audit.publish(first);
	for (const durableRoots of [-1, 0.5, "private-marker", Number.MAX_SAFE_INTEGER + 1])
		audit.publish({ ...first, durableRoots });
	expect(finish().inventory).toEqual(counts);
	const again = collectDurableControlSummary();
	audit.publish(first);
	audit.publish({ version: 1, event: "directory_inventory", complete: false });
	expect(again().inventory).toBeNull();
});
