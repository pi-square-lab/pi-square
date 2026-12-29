import { describe, expect, it } from "vitest";
import { isStoredSessionEvent } from "../src/conversation/index.js";

const baseFailureEvent = {
	type: "turn.failed" as const,
	sessionId: "session-1",
	turnId: "turn-1",
	error: { code: "EXTENSION_FAILED", message: "failed", retryable: false },
	timestamp: 1,
};

describe("conversation failure origin schema", () => {
	it("accepts the generic extension origin for new writes", () => {
		expect(
			isStoredSessionEvent({
				...baseFailureEvent,
				error: { ...baseFailureEvent.error, origin: "extension" },
			}),
		).toBe(true);
	});

	it("拒绝旧产品来源，不将其映射成当前扩展错误", () => {
		expect(isStoredSessionEvent({ ...baseFailureEvent, error: { ...baseFailureEvent.error, origin: "mcp" } })).toBe(
			false,
		);
	});
});
