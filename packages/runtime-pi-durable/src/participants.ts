import type { ConversationDocument, RuntimeDocumentParticipant, SessionEvent } from "@pi-square/runtime-core";
import type { StoredSessionEvent } from "@pi-square/runtime-core/kernel";
import { appendCustomEntry } from "./metadata.js";
import type { DurableSession } from "./session.js";

function storedEvent(event: SessionEvent, session: DurableSession): StoredSessionEvent | undefined {
	const { sessionId, timestamp } = event;
	switch (event.type) {
		case "conversation.turn.started": {
			const snapshotId = session.bridge.product?.lease.snapshot.id;
			if (!snapshotId) return;
			return { type: "turn.started", turnId: event.turnId, snapshotId, sessionId, timestamp };
		}
		case "conversation.message.appended":
			return {
				type: "message.appended",
				turnId: event.turnId,
				sessionId,
				timestamp,
				messageId: event.messageId,
				message: event.message,
			};
		case "conversation.turn.completed":
			return { type: "turn.completed", turnId: event.turnId, sessionId, timestamp, stopReason: event.stopReason };
		case "conversation.turn.cancelled":
			return { type: "turn.cancelled", turnId: event.turnId, sessionId, timestamp, reason: event.reason };
		case "conversation.turn.failed":
			return { type: "turn.failed", turnId: event.turnId, sessionId, timestamp, error: event.error };
	}
}

/** 仅串行转交已提交事实，不持有可执行输入。不在 Pi 同步观察回调内发起下一笔写入。 */
export class ProductParticipants {
	private pending = Promise.resolve();
	private initialized = 0;
	private unsubscribe?: () => void;
	constructor(private readonly participants: readonly RuntimeDocumentParticipant[]) {}

	private callbacks = 0;
	get notifying() {
		return this.callbacks > 0;
	}
	async notify(document: ConversationDocument) {
		this.callbacks++;
		try {
			for (const participant of this.participants.slice(0, this.initialized))
				await participant.onDocumentChanged(document);
		} finally {
			this.callbacks--;
		}
	}

	async initialize(session: DurableSession) {
		for (const participant of this.participants) {
			await participant.initialize(session.projection.document, {
				appendCustomEntry: (entry) => appendCustomEntry(session, entry),
			});
			this.initialized++;
		}
		this.unsubscribe = session.events.subscribe((event) => {
			const fact = storedEvent(event, session);
			if (!fact) return;
			this.pending = this.pending.then(async () => {
				if (fact.type === "message.appended") await this.notify(session.projection.document);
				this.callbacks++;
				try {
					for (const participant of this.participants) await participant.onSessionEvent?.(fact);
				} finally {
					this.callbacks--;
				}
			});
			// wait / stop 和下一轮准入仍取得原始失败，不允许跳过失败继续运行。
			void this.pending.catch(() => console.warn("Durable product participant failed"));
		});
	}

	flush() {
		return this.pending;
	}

	detach() {
		this.unsubscribe?.();
		this.unsubscribe = undefined;
	}

	async close() {
		this.detach();
		const failures: unknown[] = [];
		try {
			await this.pending;
		} catch (error) {
			failures.push(error);
		}
		for (const participant of this.participants) {
			try {
				await participant.dispose?.();
			} catch (error) {
				failures.push(error);
			}
		}
		if (failures.length) throw new AggregateError(failures, "Durable product participant shutdown failed");
	}
}
