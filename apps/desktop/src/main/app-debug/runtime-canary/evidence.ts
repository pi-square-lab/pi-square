import { dirname, join } from "node:path";
import type { HistoryEntry, RuntimeHost } from "@pi-square/runtime-core";
import { processingRecordsCwd } from "@pi-square/runtime-knowledge";
import { z } from "zod";
import { canaryKnowledgeArguments } from "../../../shared/runtime-canary-knowledge.js";
import type { DesktopRuntimeHost } from "../../agent-runtime/desktop-runtime-host.js";
import type { DesktopConversationService } from "../../conversations/desktop-conversation-service.js";
import type { DebugDefinition } from "../types.js";
import {
	RUNTIME_CANARY_FIRST_PROMPT,
	RUNTIME_CANARY_KNOWLEDGE_COMPLETE,
	RUNTIME_CANARY_KNOWLEDGE_FAILURE_SOURCE_PATH,
	RUNTIME_CANARY_KNOWLEDGE_NO_PAGE,
	RUNTIME_CANARY_KNOWLEDGE_NO_PAGE_SOURCE_PATH,
	RUNTIME_CANARY_KNOWLEDGE_PENDING_SOURCE_PATH,
	RUNTIME_CANARY_KNOWLEDGE_SOURCE_PATH,
	RUNTIME_CANARY_MCP_PROMPT,
	RUNTIME_CANARY_MODEL_ID,
	RUNTIME_CANARY_MODEL_PROVIDER,
	RUNTIME_CANARY_RESTART_PROMPT,
} from "./contracts.js";
import { canarySkillPrompt } from "./skill-turn.js";

export function isCanaryProfile(packaged: boolean, env: NodeJS.ProcessEnv) {
	return (
		!!canaryKnowledgeArguments(packaged, env) &&
		/^\.pi-square-ui-fresh-[a-f0-9]{8}$/.test(env.PI_SQUARE_CONFIG_DIR ?? "")
	);
}

const sources = {
	success: RUNTIME_CANARY_KNOWLEDGE_SOURCE_PATH,
	aborted: RUNTIME_CANARY_KNOWLEDGE_PENDING_SOURCE_PATH,
	providerFailure: RUNTIME_CANARY_KNOWLEDGE_FAILURE_SOURCE_PATH,
	noPage: RUNTIME_CANARY_KNOWLEDGE_NO_PAGE_SOURCE_PATH,
};
const request = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("knowledge") }),
	z.strictObject({ kind: z.literal("pending"), success: z.uuid() }),
	z.strictObject({ kind: z.literal("initial") }),
	z.strictObject({ kind: z.literal("skill") }),
	z.strictObject({ kind: z.literal("conversation"), id: z.string().min(1) }),
]);
function unavailable(): never {
	throw new Error("Unverified Runtime Canary evidence");
}

function userText(entry: HistoryEntry) {
	if (entry.type !== "message" || entry.message.role !== "user") return;
	const content = entry.message.content;
	if (typeof content === "string") return content;
	return content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("\n");
}

/** 持久投影中的 turnId 只在本族内唯一。不得拼接另一族的用户输入和助手终态。 */
export function knowledgeOutcome(id: string, entries: readonly HistoryEntry[]) {
	const first = entries[0];
	if (first?.type !== "message" || !first.turnId || first.messageId !== id || !userText(first)) unavailable();
	if (
		entries.some(
			(item, i) =>
				item.type !== "message" || item.turnId !== first.turnId || (i > 0 && item.message.role === "user"),
		)
	)
		unavailable();
	const prompt = userText(first)!;
	const matches = Object.entries(sources).filter(([, path]) => prompt.includes(`source_path=${path}，`));
	if (matches.length !== 1) unavailable();
	const kind = matches[0][0];
	// 中止可能只留下已提交的输入；仍须由外层核实当轮中止、退出和实际交锁。
	if (kind === "aborted" && entries.length === 1) return kind;
	const last = entries.at(-1);
	if (last?.type !== "message" || last.message.role !== "assistant") unavailable();
	const answer = last.message;
	if (answer.provider !== RUNTIME_CANARY_MODEL_PROVIDER || answer.model !== RUNTIME_CANARY_MODEL_ID) unavailable();
	if (kind === "providerFailure") {
		if (
			entries.length !== 2 ||
			answer.stopReason !== "error" ||
			answer.failure?.code !== "AI_TRANSPORT_FAILED" ||
			answer.errorMessage !== "AI_TRANSPORT_FAILED"
		)
			unavailable();
	} else if (kind === "aborted") {
		if (answer.stopReason !== "aborted") unavailable();
	} else {
		const marker = kind === "success" ? RUNTIME_CANARY_KNOWLEDGE_COMPLETE : RUNTIME_CANARY_KNOWLEDGE_NO_PAGE;
		if (
			answer.stopReason !== "stop" ||
			answer.content.length !== 1 ||
			answer.content[0].type !== "text" ||
			answer.content[0].text !== marker
		)
			unavailable();
	}
	return kind;
}

type Service = Pick<DesktopConversationService, "knowledgeRecords" | "resolveSearchAccess" | "onTeamClaim">;
type Host = Partial<
	Pick<
		DesktopRuntimeHost,
		"readDesktopHistoryPage" | "listManagedSearchSessions" | "managedHistorySignal" | "activeManagedCwd"
	>
>;

export function canaryEvidence(
	home: string,
	service: Service,
	host?: RuntimeHost & Host,
	argv: readonly string[] = process.argv,
): DebugDefinition {
	const cwd = join(dirname(home), "workspace");
	return {
		id: "runtime-canary.evidence",
		category: "runtime-canary",
		title: "Verify managed Canary history",
		summary: "Check only fixed fixture markers through existing read grants.",
		inputSchema: { description: "Knowledge outcomes, an active fixture window turn or a resumed conversation ID." },
		examples: [],
		validateInput: (value) => request.parse(value),
		async run(input, context) {
			const query = request.parse(input);
			context.signal?.throwIfAborted();
			const windowTurn = query.kind === "initial" || query.kind === "skill";
			if (windowTurn) {
				const scope = query.kind === "skill" ? "project" : "knowledge";
				const flags = argv.filter((arg) => arg.startsWith("--pi-square-managed-"));
				if (flags.length !== 1 || flags[0] !== `--pi-square-managed-${scope}`) unavailable();
			}
			const knowledge = query.kind === "knowledge" || query.kind === "pending";
			const records = knowledge ? service.knowledgeRecords : undefined;
			if (knowledge && records?.cwd !== processingRecordsCwd(join(home, "knowledges"))) unavailable();
			if (query.kind === "pending") {
				// 活跃轮不读取正文或文件名。必须由原授权提供身份，第二代再核实同一记录。
				if (!records) unavailable();
				const { activeKnowledgeFamily } = await import("../../knowledge/managed-round.js");
				context.signal?.throwIfAborted();
				records.check();
				const pending = activeKnowledgeFamily(records.signal, join(home, "knowledges"));
				if (!pending || pending === query.success) unavailable();
				return { pending };
			}
			const rows = records ? await records.list() : await host?.listManagedSearchSessions?.(cwd);
			if (!rows?.length || rows.length > 4) unavailable();
			const verified: { id: string; kind: string; path?: string }[] = [];
			const leases: AbortSignal[] = [];
			let claimed = false;
			const cleanup: (() => void)[] = [];
			try {
				for (const row of rows) {
					const { id, path, agentId } = row;
					if (query.kind === "conversation" && id !== query.id) continue;
					if (windowTurn && host?.activeManagedCwd?.(path) !== cwd) continue;
					if (!agentId || row.cwd !== (records?.cwd ?? cwd)) unavailable();
					const lease = records?.signal ?? host?.managedHistorySignal?.(id);
					if (!lease || lease.aborted) unavailable();
					leases.push(lease);
					const off = service.onTeamClaim(path, () => {
						claimed = true;
					});
					if (off) cleanup.push(off);
					const check = async () => {
						context.signal?.throwIfAborted();
						if (
							!(await service.resolveSearchAccess(row.cwd, path, id, agentId, records))?.readHistory ||
							claimed ||
							lease.aborted
						)
							unavailable();
					};
					await check();
					const page = records
						? await records.readPage(path, id, { limit: 40 })
						: await host?.readDesktopHistoryPage?.(path, { limit: 40 });
					if (!page || page.before || page.total !== page.entries.length) unavailable();
					await check();
					if (records) {
						verified.push({ id, kind: knowledgeOutcome(id, page.entries) });
					} else if (windowTurn) {
						// 只验窗口已经提交的首轮，不接受 Debug 提供的路径、Skill 或输入正文。
						const entries = page.entries.filter((entry) => entry.type !== "assistant_turn_timing");
						const [first, last] = entries;
						if (
							first?.type !== "message" ||
							!first.turnId ||
							userText(first) !== (query.kind === "skill" ? canarySkillPrompt : RUNTIME_CANARY_FIRST_PROMPT)
						)
							unavailable();
						if (entries.length === 1 || host?.getState(id).isStreaming) return { pending: true };
						if (
							entries.length !== 2 ||
							last?.type !== "message" ||
							last.turnId !== first.turnId ||
							last.message.role !== "assistant" ||
							last.message.provider !== RUNTIME_CANARY_MODEL_PROVIDER ||
							last.message.model !== RUNTIME_CANARY_MODEL_ID ||
							last.message.stopReason !== "stop" ||
							last.message.content.length !== 1 ||
							last.message.content[0].type !== "text" ||
							last.message.content[0].text !== "DESKTOP_PROCESS_CANARY_FIRST"
						)
							unavailable();
						verified.push({ id, kind: query.kind, path });
					} else {
						const inputs = page.entries.map(userText);
						const restart = inputs.indexOf(RUNTIME_CANARY_RESTART_PROMPT);
						if (restart < 0 || inputs.indexOf(RUNTIME_CANARY_MCP_PROMPT) <= restart) unavailable();
						verified.push({ id, kind: "conversation" });
					}
				}
				context.signal?.throwIfAborted();
				records?.check();
				if (claimed || leases.some((lease) => lease.aborted) || !verified.length) unavailable();
				return verified;
			} finally {
				for (const off of cleanup) off();
			}
		},
	};
}
