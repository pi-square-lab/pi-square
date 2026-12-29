import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createKnowledgePageWriter,
	readManifest,
	readTagsIndex,
	rebuildAllCaches,
	scanWikiPages,
	type WritePageRequest,
} from "@pi-square/runtime-knowledge";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createKnowledgeProcessingTools } from "../src/composition/index.js";

describe("Knowledge processing batches", () => {
	const directories: string[] = [];

	afterEach(async () => {
		for (const directory of directories.splice(0).reverse()) {
			await rm(directory, { recursive: true, force: true });
		}
	});

	it("matches the existing writer baseline while concurrent sessions share one write session", async () => {
		const root = await temporaryDirectory("greenfield-kb-batches-");
		const baselineRoot = await temporaryDirectory("greenfield-kb-baseline-");
		const requests = [PAGE_A, PAGE_B] as const;

		const baselineWriter = await createKnowledgePageWriter(baselineRoot);
		for (const request of requests) {
			await baselineWriter.write(request, "2026-07-31T00:00:00.000Z");
		}

		const writer = await createKnowledgePageWriter(root);
		const sharedWrite = vi.fn(writer.write.bind(writer));
		const host = createTestKnowledgeRuntime(root);
		await Promise.all(
			requests.map(async (page, index) => {
				const tools = createKnowledgeProcessingTools([page.title], {
					...host,
					write: { ...host.write, write: sharedWrite },
				});
				const tool = tools.get("kb_write_page");
				if (!tool) throw new Error("Missing managed writer");
				const result = await tool.execute({
					sessionId: `batch-${index}`,
					turnId: "write",
					toolCallId: "page",
					signal: new AbortController().signal,
					input: { description: `Write ${page.source_path}`, ...page },
				});
				expect(JSON.stringify(result.content)).toContain(page.path.split("/").at(-1)?.split(".")[0]);
			}),
		);
		expect(sharedWrite).toHaveBeenCalledTimes(2);
		expect(await readNormalizedKnowledgeSnapshot(root)).toEqual(await readNormalizedKnowledgeSnapshot(baselineRoot));
	});

	async function temporaryDirectory(prefix: string): Promise<string> {
		const directory = await mkdtemp(join(tmpdir(), prefix));
		directories.push(directory);
		return directory;
	}
});

function createTestKnowledgeRuntime(root: string) {
	return {
		query: {
			listAvailableTags: async () => [],
			queryByTags: async () => [],
		},
		write: {
			write: async () => ({ action: "create" as const, id: "unused", path: "unused.md" }),
			resolveAbsolutePath: (path: string) => join(root, "wiki", path),
		},
	};
}

async function readNormalizedKnowledgeSnapshot(root: string): Promise<unknown> {
	await rebuildAllCaches(root);
	const [{ pages, errors }, manifest, tags] = await Promise.all([
		scanWikiPages(root),
		readManifest(root),
		readTagsIndex(root),
	]);
	const sortedPages = [...pages].sort((left, right) =>
		left.frontmatter.source_path.localeCompare(right.frontmatter.source_path),
	);
	const sourcePathById = new Map(sortedPages.map((page) => [page.frontmatter.id, page.frontmatter.source_path]));
	return {
		errors,
		physicalPaths: sortedPages.map(({ frontmatter, path }) => normalizeGeneratedPath(path, frontmatter.id)).sort(),
		pages: sortedPages.map(({ body, frontmatter }) => ({
			source: frontmatter.source,
			sourcePath: frontmatter.source_path,
			sourceHash: frontmatter.source_hash,
			tags: frontmatter.tags,
			title: frontmatter.title,
			summary: frontmatter.summary,
			orphanedAt: frontmatter.orphaned_at,
			body,
		})),
		manifest: manifest.pages
			.map((entry) => ({
				source_path: entry.source_path,
				source_hash: entry.source_hash,
				orphaned_at: entry.orphaned_at,
			}))
			.sort((left, right) => left.source_path.localeCompare(right.source_path)),
		tags: Object.fromEntries(
			Object.entries(tags.tags)
				.map(([tag, ids]) => [tag, ids.map((id) => sourcePathById.get(id) ?? `missing:${id}`).sort()] as const)
				.sort(([left], [right]) => left.localeCompare(right)),
		),
	};
}

function normalizeGeneratedPath(path: string, id: string): string {
	const generatedSuffix = `-${id.slice(0, 8)}.md`;
	return path.endsWith(generatedSuffix) ? `${path.slice(0, -generatedSuffix.length)}-<generated>.md` : path;
}

const PAGE_A: WritePageRequest = {
	path: "产品/api.md",
	source: "手册",
	source_path: "手册/api.md",
	source_hash: "hash-a",
	tags: ["api", "manual"],
	title: "API",
	summary: "API 文档",
	body: "# API\n\n内容 A",
};

const PAGE_B: WritePageRequest = {
	path: "产品/api.md",
	source: "手册",
	source_path: "手册/billing.md",
	source_hash: "hash-b",
	tags: ["billing", "manual"],
	title: "Billing",
	summary: "计费文档",
	body: "# Billing\n\n内容 B",
};
