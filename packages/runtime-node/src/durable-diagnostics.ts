import { channel } from "node:diagnostics_channel";
import type { DurableErrorCode, DurableRole } from "./durable-protocol/contract.js";
import type { DurableChildRole } from "./durable-supervisor/types.js";

const audit = channel("pi-square.runtime-node.durable");

type Slot = { index: number; epoch: number };
type Open = Slot & { mode: "create" | "resume" };
type Observation =
	| { event: "directory_inventory"; complete: false }
	| {
			event: "directory_inventory";
			complete: true;
			native: number;
			legacyV1: number;
			legacyV2: number;
			legacyV3: number;
			legacyOther: number;
			durableRoots: number;
			durableBranches: number;
	  }
	| { event: "kernel_assembled"; mode: "create" | "resume" }
	| { event: "legacy_import"; result: "created" | "reused" | "incompatible" }
	| (Slot & { event: "ready" | "lost" | "handshake_failed"; role: DurableChildRole })
	| { event: "restart" | "circuit_open"; role: DurableChildRole; index: number; attempt: number }
	| (Open & { event: "open_blocked"; reason: DurableErrorCode | "occupied" | "capacity" | "local" })
	| (Open & { event: "opened"; queued: number; paused: boolean })
	| (Slot & { event: "receipt_pending" | "receipt_confirmed"; status: "cancelled" | "accepted" | "other" })
	| { event: "reply_dropped" | "event_dropped" | "stream_gap"; role: DurableRole; peer: DurableRole; epoch: number };

/** 只传当前进程的固定分类和计数；不透传错误、会话主体、请求或收据。 */
export function observeDurable(record: Observation) {
	if (audit.hasSubscribers) audit.publish({ version: 1, ...record });
}
