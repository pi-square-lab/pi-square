import { randomUUID } from "node:crypto";
import type { SessionEvent } from "@pi-square/runtime-core";
import { ExecutionObservations } from "./execution-observations.js";

type Payload<T> = T extends SessionEvent
	? Omit<T, "schemaVersion" | "sessionId" | "eventId" | "timestamp" | "source">
	: never;

export class SessionEvents {
	readonly execution = new ExecutionObservations();
	private readonly handlers = new Set<(event: SessionEvent) => void>();
	constructor(readonly sessionId: string) {}

	subscribe(handler: (event: SessionEvent) => void) {
		this.handlers.add(handler);
		return () => this.handlers.delete(handler);
	}

	emit(payload: Payload<SessionEvent>) {
		if (payload.type === "conversation.turn.started") {
			this.emit({ type: "session.lifecycle", phase: "agent_start", turnId: payload.turnId });
			this.emit({ type: "session.lifecycle", phase: "turn_start", turnId: payload.turnId });
		}
		const base = {
			schemaVersion: 1 as const,
			eventId: randomUUID(),
			sessionId: this.sessionId,
			timestamp: Date.now(),
		};
		const event: SessionEvent =
			payload.channel === "assistant"
				? { ...base, ...payload, source: "agent" }
				: { ...base, ...payload, source: payload.type.startsWith("tool.") ? "tool" : "runtime-core" };
		this.execution.observe(event);
		for (const handler of this.handlers) {
			try {
				handler(event);
			} catch {
				console.warn("Durable session observer failed");
			}
		}
		if (
			payload.type === "conversation.turn.completed" ||
			payload.type === "conversation.turn.failed" ||
			payload.type === "conversation.turn.cancelled"
		) {
			const { turnId } = payload;
			if (payload.type === "conversation.turn.cancelled")
				this.emit({ type: "session.lifecycle", phase: "aborted", turnId });
			this.emit({ type: "session.lifecycle", phase: "turn_end", turnId });
			this.emit({ type: "session.lifecycle", phase: "agent_end", turnId });
		}
	}

	close() {
		this.handlers.clear();
		this.execution.close();
	}
}
