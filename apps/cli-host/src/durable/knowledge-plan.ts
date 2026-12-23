import { createHash } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import { z } from "zod";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const source = z
	.strictObject({
		source: z.string().min(1),
		source_path: z.string().regex(/\.(txt|md)$/i),
		source_hash: digest,
		id: z.string().min(1).optional(),
		oldHash: digest.optional(),
	})
	.refine((item) => {
		const parts = item.source_path.split("/");
		return (
			!!item.id === !!item.oldHash &&
			parts.length > 1 &&
			parts[0] === item.source &&
			parts.every((p) => p && !p.startsWith(".") && !p.includes("\\") && !p.includes(":"))
		);
	});
export const knowledgePlan = z
	.strictObject({
		root: z.string().refine((path) => isAbsolute(path) && resolve(path) === path),
		batches: z
			.array(
				z.strictObject({
					family: z.string().uuid(),
					promptDigest: digest,
					sources: z.array(source).min(1).max(20),
				}),
			)
			.min(1)
			.max(32),
	})
	.refine(({ batches }) => {
		const paths = batches.flatMap((batch) => batch.sources.map((item) => item.source_path));
		return new Set(paths).size === paths.length && new Set(batches.map((b) => b.family)).size === batches.length;
	});
export type KnowledgePlan = z.infer<typeof knowledgePlan>;
export const knowledgeNames = ["todo", "kb_list_available_tags", "kb_read_source", "kb_write_page"] as const;
export function knowledgeTarget(revision: string, name: string) {
	return `knowledge:${revision}:${name}`;
}
export function knowledgeVersion(plan: KnowledgePlan, guide: string) {
	return createHash("sha256")
		.update(JSON.stringify(["knowledge-text-v1", plan, guide]))
		.digest("hex");
}
