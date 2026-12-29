import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { SessionEvent } from "../src/contracts.js";

type RuntimeSessionEventType = Exclude<SessionEvent, { readonly channel: "assistant" }>["type"];

interface SessionEventProducer {
	/** Source file, relative to `packages/runtime-core/src`, that constructs the event. */
	readonly file: string;
	/** The `type` literal written there when the event is built from an observation of another name. */
	readonly literal?: string;
}

/**
 * Every Runtime SessionEvent type and where it is produced.
 *
 * `satisfies Record<…>` keeps this exhaustive: adding an event type to the contract
 * fails to compile until its producer is named here, and an event type removed from
 * the contract must be removed here too. The test below checks that each named file
 * really constructs the event, so a type whose producer disappears cannot linger in
 * the contract while consumers keep branching on it.
 */
const SESSION_EVENT_PRODUCERS = {
	"session.lifecycle": { file: "../../runtime-pi-durable/src/events.ts" },
	"session.context.state": { file: "session-context-state.ts" },
	"session.path_changed": { file: "runtime-host/runtime-host.ts" },
	"conversation.turn.started": { file: "../../runtime-pi-durable/src/projection.ts" },
	"conversation.turn.completed": { file: "../../runtime-pi-durable/src/projection.ts" },
	"conversation.turn.cancelled": { file: "../../runtime-pi-durable/src/projection.ts" },
	"conversation.turn.failed": { file: "../../runtime-pi-durable/src/projection.ts" },
	"conversation.message.appended": { file: "../../runtime-pi-durable/src/projection.ts" },
	"model.request.started": { file: "../../runtime-pi-durable/src/model.ts" },
	"tool.start": { file: "../../runtime-pi-durable/src/tool.ts" },
	"tool.update": { file: "../../runtime-pi-durable/src/tool.ts" },
	"tool.phase": { file: "../../runtime-pi-durable/src/tool.ts" },
	"tool.end": { file: "../../runtime-pi-durable/src/tool.ts" },
	"usage.update": { file: "../../runtime-pi-durable/src/projection.ts" },
	error: { file: "../../runtime-pi-durable/src/session.ts" },
	"session.extension": { file: "session-extensions/contracts.ts" },
	active_tools_update: { file: "runtime-host/runtime-host-session-event-relay.ts" },
	"session.notice": { file: "session-observation.ts" },
	"compaction.start": { file: "session-observation.ts" },
	"compaction.end": { file: "../../runtime-pi-durable/src/session.ts" },
	"retry.start": { file: "session-observation.ts" },
	"retry.end": { file: "session-observation.ts" },
	"queue.changed": { file: "../../runtime-pi-durable/src/queue.ts" },
} satisfies Record<RuntimeSessionEventType, SessionEventProducer>;

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

describe("SessionEvent contract", () => {
	it.each(Object.entries(SESSION_EVENT_PRODUCERS) as Array<[RuntimeSessionEventType, SessionEventProducer]>)(
		"%s has a producer",
		(type, producer) => {
			const source = readFileSync(new URL(`../src/${producer.file}`, import.meta.url), "utf8");
			const literal = producer.literal ?? type;
			expect(source).toMatch(new RegExp(`type:\\s*"${escapeRegExp(literal)}"`, "u"));
		},
	);
});
