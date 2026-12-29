import { copyJson, type JsonValue } from "@earendil-works/chord/json";
import type { UserInput } from "@earendil-works/pi-durable";
import type { RuntimeTurnPrompt } from "@pi-square/runtime-core";
import type { SessionContextRecord } from "@pi-square/runtime-core/kernel";

function object(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
export function isQueuedModelSelection(value: unknown, reasoning: unknown): value is string {
	if (reasoning !== undefined && (typeof reasoning !== "string" || !/^[a-z][a-z0-9_-]{0,31}$/.test(reasoning)))
		return false;
	if (typeof value !== "string") return false;
	const separator = value.indexOf("/");
	return separator > 0 && !!value.slice(0, separator).trim() && !!value.slice(separator + 1).trim();
}
export function isInputMetadata(
	data: unknown,
): data is Pick<RuntimeTurnPrompt, "context" | "attachments" | "promptRef" | "metadata" | "modelKey" | "reasoning"> {
	if (
		!object(data) ||
		Object.keys(data).some(
			(key) => !["attachments", "context", "promptRef", "metadata", "modelKey", "reasoning"].includes(key),
		) ||
		((data.modelKey !== undefined || data.reasoning !== undefined) &&
			!isQueuedModelSelection(data.modelKey, data.reasoning)) ||
		(data.metadata !== undefined && !object(data.metadata))
	)
		return false;
	const { promptRef, attachments, context } = data;
	return (
		(promptRef === undefined ||
			(object(promptRef) && typeof promptRef.kind === "string" && typeof promptRef.name === "string")) &&
		(attachments === undefined ||
			(Array.isArray(attachments) &&
				attachments.every(
					(a) =>
						object(a) &&
						typeof a.path === "string" &&
						(a.kind === "file" || a.kind === "directory" || a.kind === "image"),
				))) &&
		(context === undefined ||
			(Array.isArray(context) &&
				context.every(
					(c) =>
						object(c) &&
						typeof c.type === "string" &&
						typeof c.modelVisible === "boolean" &&
						(typeof c.content === "string" ||
							(Array.isArray(c.content) &&
								c.content.every(
									(b) =>
										object(b) &&
										((b.type === "text" && typeof b.text === "string") ||
											(b.type === "image" && typeof b.data === "string" && typeof b.mimeType === "string")),
								))),
				)))
	);
}
export const contextKind = "pi-square.context";

export function readContext(data: JsonValue | undefined) {
	if (!object(data) || data.version !== 1) throw new Error("Invalid Durable context entry");
	const payload: unknown = { context: [data.record] };
	if (!isInputMetadata(payload) || !payload.context?.[0]) throw new Error("Invalid Durable context entry");
	const record = payload.context[0];
	const { type, content, display, modelVisible, metadata, timestamp } = record;
	if (
		!type.trim() ||
		(display !== undefined && typeof display !== "boolean") ||
		typeof timestamp !== "number" ||
		!Number.isSafeInteger(timestamp) ||
		!Number.isFinite(new Date(timestamp).getTime())
	)
		throw new Error("Invalid Durable context record");
	return { type, content, display: display ?? false, modelVisible, metadata, timestamp };
}

export function contextModel({ content, timestamp, modelVisible }: ReturnType<typeof readContext>) {
	if (!modelVisible) return;
	const visible =
		typeof content === "string"
			? content
			: content.map((block) =>
					block.type === "text"
						? { type: block.type, text: block.text }
						: { type: block.type, mimeType: block.mimeType, data: block.data },
				);
	return [{ role: "user" as const, content: visible, timestamp }];
}

export function prepareContext(records: readonly SessionContextRecord[], trigger: boolean) {
	if (!Array.isArray(records) || !records.length) throw new Error("Missing Durable context");
	const entries = records.map((record: SessionContextRecord) => {
		const data = copyJson(
			{ version: 1, record: { ...record, timestamp: record.timestamp ?? Date.now() } },
			{ omitUndefinedProperties: true },
		);
		const model = contextModel(readContext(data));
		return { kind: contextKind, data, ...(model && { model }) };
	});
	// Pi 只回答用户或工具结果帧。不能用隐藏记录或空占位伪造一次模型调用。
	const content = entries.flatMap((entry) => entry.model ?? []).at(-1)?.content;
	if (
		trigger &&
		!(typeof content === "string"
			? content.trim()
			: content?.some((c) => (c.type === "text" ? c.text.trim() : c.data.trim())))
	)
		throw new Error("Missing model-visible Durable context");
	return entries;
}

export function restoreInput(content: UserInput, messageId: string, data: unknown = {}): RuntimeTurnPrompt {
	if (!isInputMetadata(data)) throw new Error("Invalid Durable input metadata");
	const text =
		typeof content === "string"
			? content
			: content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
	const images = typeof content === "string" ? [] : content.filter((part) => part.type === "image");
	// Chord 的事务草稿是 Proxy；离开事务前只物化已验证的 JSON 值。
	return JSON.parse(JSON.stringify({ ...data, text, messageId, ...(images.length && { images }) }));
}
