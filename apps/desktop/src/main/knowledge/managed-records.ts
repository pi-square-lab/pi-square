import { lstat, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
	type CliTextOptions,
	type KnowledgePlan,
	knowledgeHistoryRevision,
	knowledgeVersion,
} from "@pi-square/cli-host/durable/text-binding";
import { CODING_AGENT_KNOWLEDGE_TEXT_GUIDE } from "@pi-square/coding-agent/composition";
import type { HistoryEntry } from "@pi-square/runtime-core";
import { processingRecordsCwd } from "@pi-square/runtime-knowledge";
import type { DurableCatalogRow } from "@pi-square/runtime-node/durable";
import { z } from "zod";
import { managedDirectoryReader } from "../agent-runtime/managed-directory-reader.js";
import { getAppLogger } from "../logger.js";

const file = "knowledge-history-v1.json";
const uuid = z.string().uuid();
const metadata = z.strictObject({
	version: z.literal(1),
	materials: z.string().regex(/^[a-f0-9]{64}$/),
	families: z.array(uuid).min(1).max(32),
});

/** 只记录复算离线绑定所需的材料摘要与批次 ID。没有提示、原文、执行策略或凭据。 */
export async function publishKnowledgeRecord(directory: string, plan: KnowledgePlan) {
	const record = metadata.parse({
		version: 1,
		materials: knowledgeVersion(plan, CODING_AGENT_KNOWLEDGE_TEXT_GUIDE),
		families: plan.batches.map((item) => item.family),
	});
	await writeFile(join(directory, file), JSON.stringify(record), { flag: "wx", mode: 0o600, flush: true });
}

export function createKnowledgeRecords(
	options: Pick<CliTextOptions, "entries" | "model"> & {
		root: string;
		subject: string;
		signal: AbortSignal;
		verify(): void;
	},
) {
	const { entries, signal, subject, verify } = options;
	const model = structuredClone(options.model);
	const cwd = processingRecordsCwd(options.root);
	const root = join(cwd, ".pi-square", "sessions");
	const reader = managedDirectoryReader(entries, signal);
	function check() {
		signal.throwIfAborted();
		verify();
	}
	function owns(path: string) {
		const round = dirname(dirname(path));
		return (
			dirname(round) === root &&
			uuid.safeParse(basename(round)).success &&
			/^[a-f0-9]{64}\.pi$/.test(basename(dirname(path))) &&
			path === join(round, basename(dirname(path)), "session.sqlite")
		);
	}
	async function source(directory: string) {
		check();
		const round = basename(directory);
		if (dirname(directory) !== root || !uuid.safeParse(round).success || (await realpath(directory)) !== directory)
			throw new Error("Invalid knowledge directory");
		const path = join(directory, file);
		const info = await lstat(path);
		if (!info.isFile() || info.nlink !== 1 || info.size > 4096) throw new Error("Invalid knowledge record");
		const { materials, families } = metadata.parse(JSON.parse(await readFile(path, "utf8")));
		if (families[0] !== round || new Set(families).size !== families.length)
			throw new Error("Invalid knowledge batch");
		const revision = knowledgeHistoryRevision(subject, round, model, materials);
		return () => {
			check();
			return { directory, binding: { cwd, revision, agentId: "coding-agent" }, families };
		};
	}
	async function rows(directory: string) {
		const bound = await source(directory);
		const items = await reader.read<DurableCatalogRow[]>(
			{ kind: "list", activeFamilyPaths: [], ownershipOnly: false },
			bound,
		);
		check();
		return items.filter(
			(row) =>
				row.bound === true &&
				row.id === row.familyId &&
				row.path === row.familyPath &&
				row.cwd === cwd &&
				row.agentId === "coding-agent" &&
				owns(row.path),
		);
	}
	async function list() {
		check();
		const all: DurableCatalogRow[] = [];
		const rounds = await readdir(root, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return [];
			throw error;
		});
		for (const entry of rounds) {
			if (!entry.isDirectory() || !uuid.safeParse(entry.name).success) continue;
			try {
				all.push(...(await rows(join(root, entry.name))));
			} catch {
				check();
				// 在写、缺索引或损坏的一轮不可展示，不影响旧 JSONL 及其他可验证轮次。
				getAppLogger("knowledge-service").warn("Knowledge history round unavailable");
			}
		}
		check();
		return all.sort((a, b) => b.modifiedAt - a.modifiedAt);
	}
	async function lookup(path: string) {
		if (!owns(path)) return;
		return (await rows(dirname(dirname(path)))).find((row) => row.path === path);
	}
	async function read(path: string, id: string, preview: boolean) {
		if (!owns(path)) throw new Error("Invalid knowledge path");
		const bound = await source(dirname(dirname(path)));
		const history = await reader.read<HistoryEntry[]>(
			{ kind: "history", id, path, tail: preview ? 40 : undefined },
			bound,
		);
		check();
		return history;
	}
	return { cwd, root, signal, owns, list, lookup, read, check, drain: reader.drain };
}
export type KnowledgeRecords = ReturnType<typeof createKnowledgeRecords>;
