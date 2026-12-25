import { type ConversationUserMessageViewModel, userAuthoredText } from "@shared/conversation";
import { type InputSegment, isImagePath, parseInputSegments, toTokenPath } from "@shared/lib/input-tokens";
import type { PendingMessageEdit } from "@shared/store/atoms";

type EditableInput = Pick<
	ConversationUserMessageViewModel,
	"text" | "inputSegments" | "promptRef" | "attachments" | "browserCaptures"
>;

/** 历史、前端排队快照和重启后的回执都以同一条消息的结构化附件为准。 */
export function restoreInputSegments(
	message: EditableInput,
	appshot?: ConversationUserMessageViewModel["appshot"],
): InputSegment[] {
	const { attachments = [], inputSegments } = message;
	const paths = new Map(attachments.map(({ path, kind }) => [toTokenPath(path), kind]));
	const parsed = parseInputSegments(userAuthoredText(message.text), { knownAttachmentPaths: [...paths.keys()] });
	const restored = inputSegments?.length
		? inputSegments.map((segment) => ({ ...segment }))
		: parsed.segments.map((segment): InputSegment => {
				if (segment.kind !== "file" && segment.kind !== "image") return segment;
				const kind = paths.get(toTokenPath(segment.path));
				if (kind === "image") return { kind, path: segment.path };
				if (kind === "directory") return { kind: "file", path: segment.path, isDirectory: true };
				if (kind === "file") return { kind, path: segment.path };
				return segment;
			});
	const ref = message.promptRef ?? parsed.legacyRef;
	if (ref?.kind === "skill" && !restored.some((s) => s.kind === "skill" && s.name === ref.name))
		restored.unshift({ kind: "skill", name: ref.name });
	// 输入标签使用 /，主进程回执可能仍为 Windows 原生路径。只规范化比较键。
	const covered = new Set(
		restored.flatMap((s) => (s.kind === "file" || s.kind === "image" ? [toTokenPath(s.path)] : [])),
	);
	for (const capture of message.browserCaptures ?? []) covered.add(toTokenPath(capture.imagePath));
	if (appshot?.imagePath) covered.add(toTokenPath(appshot.imagePath));
	if (appshot?.textPath) covered.add(toTokenPath(appshot.textPath));
	for (const { path, kind } of attachments) {
		const key = toTokenPath(path);
		if (covered.has(key)) continue;
		covered.add(key);
		restored.push(
			kind === "image" || (kind === "file" && isImagePath(path))
				? { kind: "image", path }
				: { kind: "file", path, isDirectory: kind === "directory" },
		);
	}
	return restored;
}

export type MessageEditMode = PendingMessageEdit["mode"];

/**
 * The latest user message is replaced in place together with its reply. An earlier
 * one branches instead: a replacement there would silently destroy every later turn.
 */
export function messageEditMode(isLastUserMessage: boolean): MessageEditMode {
	return isLastUserMessage ? "replace" : "branch";
}

/**
 * Earlier messages need their durable entry id to branch from. The latest one may
 * still be optimistic; its edit resolves the entry id (or cancels the staged send) on click.
 */
export function canEditUserMessage(input: {
	readonly enabled: boolean;
	readonly isLastUserMessage: boolean;
	readonly entryId: string | undefined;
}): boolean {
	return input.enabled && (input.isLastUserMessage || Boolean(input.entryId));
}

export function isEditingUserMessage(
	pending: PendingMessageEdit | null,
	entryId: string | undefined,
	isLastUserMessage: boolean,
): boolean {
	if (!pending) return false;
	if (entryId) return pending.entryId === entryId;
	// An optimistic latest bubble has no entry id yet; its edit resolved one from history.
	return isLastUserMessage && pending.mode === "replace";
}

interface MessageEditHistoryApi {
	replaceLastUserMessage(sessionId: string, entryId: string): Promise<unknown>;
	navigateForEdit(sessionId: string, entryId: string): Promise<unknown>;
}

/**
 * Rewinds the session to just before the edited message so the next prompt continues
 * from there. Only the conversation moves; workspace files are left as they are.
 */
export async function rewindForMessageEdit(
	api: MessageEditHistoryApi,
	runtimeId: string,
	edit: PendingMessageEdit,
): Promise<void> {
	if (edit.mode === "branch") {
		await api.navigateForEdit(runtimeId, edit.entryId);
		return;
	}
	await api.replaceLastUserMessage(runtimeId, edit.entryId);
}
