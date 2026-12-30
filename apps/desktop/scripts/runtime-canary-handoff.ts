import { realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { codingAgentSessionShardPath } from "@pi-square/coding-agent/bootstrap";
import type { DurableCatalogRow } from "@pi-square/runtime-node/durable";
import { z } from "zod";
import { managedDirectoryReader } from "../src/main/agent-runtime/managed-directory-reader.ts";

const session = z.strictObject({ id: z.string().min(1), path: z.string().min(1) });
const roundsSchema = z.array(z.uuid());
const request = z.discriminatedUnion("phase", [
	z.strictObject({ phase: z.literal("conversation"), sessions: z.tuple([session]), rounds: roundsSchema }),
	z.strictObject({ phase: z.literal("scheduler"), sessions: z.tuple([session, session]), rounds: roundsSchema }),
	z.strictObject({ phase: z.literal("batch"), sessions: z.tuple([session, session, session]), rounds: roundsSchema }),
	z.strictObject({ phase: z.literal("project"), sessions: z.tuple([session, session, session, session]), rounds: roundsSchema }),
	z.strictObject({ phase: z.literal("final"), sessions: z.tuple([session, session, session, session]), rounds: roundsSchema }),
]);

/** 只查已参与各代的全部写者。阶段不能用来缩减最终核验的会话集。 */
export async function verifyCanaryHandoff(home: string, entries: string, input: unknown, count: 2 | 4) {
	const { phase, sessions, rounds } = request.parse(input);
	if ((phase === "final") !== (count === 4) || rounds.length !== count || new Set(rounds).size !== count ||
		new Set(sessions.map(s => s.path)).size !== sessions.length || new Set(sessions.map(s => s.id)).size !== sessions.length)
		throw new Error("Incomplete Canary handoff");
	const workspace = join(dirname(home), "workspace");
	const projectDirectory = codingAgentSessionShardPath(workspace, join(home, "agent"));
	const reader = managedDirectoryReader(entries, AbortSignal.timeout(30000));
	async function verify(directory: string, id: string, path?: string) {
		if (await realpath(directory) !== directory) throw new Error("Unexpected Canary directory alias");
		// 无可见族、无历史授权，且不允许跳过任何正在写入或损坏的库。
		const rows = await reader.read<DurableCatalogRow[]>(
			{ kind: "list", activeFamilyPaths: [], ownershipOnly: true },
			() => ({ directory, binding: { cwd: directory, agentId: "canary-ownership", revision: "ownership-only" }, families: [] }),
		);
		const matches = rows.filter(row => row.id === id && row.familyId === id && row.path === row.familyPath && (!path || row.path === path));
		if (matches.length !== 1 || (path === undefined && rows.length !== 1)) throw new Error("Missing Canary family");
	}
	for (const [i, { path, id }] of sessions.entries()) {
		const directory = dirname(dirname(path));
		if (i === 2) {
			if (!/^batch-task-[a-zA-Z0-9-]+$/.test(id) || directory !== join(workspace, "Runtime Canary Batch", ".pi-square", "sessions", id)) throw new Error("Unexpected Canary batch root");
		} else if (directory !== projectDirectory) throw new Error("Unexpected Canary project root");
		await verify(directory, id, path);
	}
	for (const id of rounds) await verify(join(home, "knowledges", "processing_records", ".pi-square", "sessions", id), id);
	return true as const;
}
