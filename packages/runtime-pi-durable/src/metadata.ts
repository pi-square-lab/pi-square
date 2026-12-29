import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { copyJson, type JsonValue } from "@earendil-works/chord/json";
import type { RuntimeCustomEntryInput } from "@pi-square/runtime-core";
import type { Projection } from "./projection.js";
import type { DurableSession } from "./session.js";

export const metadataKind = "pi-square.metadata";

// 提交前与重放时使用同一检查。产品参与者可以指定自己的 ID，不能占用 Pi 生成的命名空间。
export function readMetadata(data: JsonValue | undefined, projection: Projection) {
	if (!data || typeof data !== "object" || Array.isArray(data) || data.version !== 1)
		throw new Error("Invalid Durable metadata version");
	const { type, timestamp } = data;
	if (typeof timestamp !== "string" || !Number.isFinite(Date.parse(timestamp)))
		throw new Error("Invalid Durable metadata timestamp");
	if (type === "custom") {
		const { customType, entryId } = data;
		if (typeof customType !== "string" || !customType.trim()) throw new Error("Invalid Durable custom type");
		if (entryId !== undefined) {
			if (typeof entryId !== "string" || !entryId.trim() || entryId.startsWith("pi:"))
				throw new Error("Invalid Durable custom entry identity");
			if (projection.entryNumber(entryId) !== undefined) throw new Error("Duplicate Durable custom entry");
		}
		return {
			type,
			timestamp,
			customType,
			...(entryId !== undefined && { id: entryId }),
			...(data.data !== undefined && { data: data.data }),
		} as const;
	}
	if (type === "label") {
		const { targetId, label } = data;
		if (typeof targetId !== "string" || projection.entryNumber(targetId) === undefined)
			throw new Error("Missing Durable label target");
		if (label !== undefined && typeof label !== "string") throw new Error("Invalid Durable label");
		return { type, timestamp, targetId, ...(label !== undefined && { label }) } as const;
	}
	throw new Error("Invalid Durable metadata type");
}

async function append(session: DurableSession, value: unknown, check: () => void) {
	check();
	const data = copyJson(value, { omitUndefinedProperties: true });
	await session.root.commit(async (tx) => {
		// Pi 可以在上一笔提交公布前运行当前回调。先读本会话尾部，让 ID 校验看到此前提交。
		await tx.scanEntries({ conversationId: session.root.id, order: "descending" }, 1);
		check();
		readMetadata(data, session.projection);
		// 无 model、head 或 edits 的 Entry 不改变模型上下文，也不占用 Inbox。
		await tx.appendEntry(session.root.id, { kind: metadataKind, data });
	}, ctx);
	await session.participants?.notify(session.projection.document);
}

/** 仅供同会话已装配的参与者在关闭排空前结算，不通过外部 metadataController 暴露。 */
export function appendCustomEntry(
	session: DurableSession,
	{ entryId, customType, data, timestamp }: RuntimeCustomEntryInput,
) {
	return append(session, { version: 1, type: "custom", entryId, customType, data, timestamp }, () =>
		session.assertParticipantWritable(),
	);
}

export function appendEntry(session: DurableSession, customType: string, data?: unknown) {
	return append(session, { version: 1, type: "custom", customType, data, timestamp: new Date().toISOString() }, () =>
		session.assertOpen(),
	);
}

export function setLabel(session: DurableSession, targetId: string, label?: string) {
	return append(session, { version: 1, type: "label", targetId, label, timestamp: new Date().toISOString() }, () =>
		session.assertOpen(),
	);
}
