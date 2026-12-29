import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ensureKnowledgeDirs, hashContent, rawsDir, scanWikiPages, wikiDir } from "@pi-square/runtime-knowledge";
import { expect, it, onTestFinished } from "vitest";
import { createNodeKnowledgeRound, NodeKnowledgeWriteRejected } from "./index.js";

const now = "2026-12-23T00:00:00Z";
const signal = new AbortController().signal;

async function fixture() {
	const root = await realpath(await mkdtemp(join(import.meta.dirname, ".knowledge-")));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	await ensureKnowledgeDirs(root);
	async function raw(name: string, body: string) {
		const source = { source: "手册", source_path: `手册/${name}`, source_hash: hashContent(body) };
		const path = join(rawsDir(root), source.source_path);
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, body);
		const page = { ...source, path: "操作/部署.md", title: name, tags: ["部署"], summary: "安装", body };
		const request = { sessionId: "session", turnId: "turn", toolCallId: "read", input: { path }, signal };
		return { source, path, page, request };
	}
	return { root, raw, wiki: wikiDir(root) };
}

it("同一轮并发批次遇到合法同名页时分流，下一轮按旧版本原位更新", async () => {
	const { root, raw } = await fixture();
	const inputs = await Promise.all([raw("安装.txt", "first"), raw("手动.md", "second"), raw("自动.md", "third")]);
	const round = await createNodeKnowledgeRound(root);
	const results = await Promise.all(inputs.map(({ source, page }) => round.write(source, page, now, signal)));
	expect(new Set(results.map((result) => result.path)).size).toBe(3);
	for (const [index, result] of results.entries()) {
		expect(result.action).toBe("create");
		expect(await readFile(round.resolveAbsolutePath(result.path), "utf8")).toContain(inputs[index].page.body);
	}
	const original = results[1];
	const updated = await raw("手动.md", "new content");
	const source = { ...updated.source, id: original.id, oldHash: inputs[1].source.source_hash };
	const next = await createNodeKnowledgeRound(root);
	const result = await next.write(source, { ...updated.page, id: original.id }, now, signal);
	expect(result).toMatchObject({ action: "update", id: original.id, path: original.path });
	const { pages } = await scanWikiPages(root);
	expect(pages).toHaveLength(3);
	expect(pages.find((page) => page.path === original.path)).toMatchObject({
		body: "new content",
		frontmatter: { id: original.id, ...updated.source },
	});
	expect(await next.query.listAvailableTags()).toEqual([{ tag: "部署", count: 3 }]);
});

it("只投递授权文本的请求行，范围外字节变化同样阻止读和写", async () => {
	const { root, raw } = await fixture();
	const tail = "尾".repeat(24000);
	const { source, page, path, request } = await raw("文档.md", `第一段\n第二段\n${tail}`);
	const round = await createNodeKnowledgeRound(root);
	const window = { ...request, input: { path, offset: 2, limit: 1 } };
	const result = await round.read(source, window);
	expect(result.content).toMatchObject([{ type: "text", text: expect.stringContaining("2:第二段") }]);
	expect(JSON.stringify(result.content)).not.toContain("第一段");
	await expect(round.read(source, { ...request, input: { path: `${path}.other` } })).rejects.toThrow();
	await writeFile(path, `${page.body}changed`);
	await expect(round.read(source, window)).rejects.toThrow();
	await expect(round.write(source, page, now, signal)).rejects.toBeInstanceOf(NodeKnowledgeWriteRejected);
	expect((await scanWikiPages(root)).pages).toEqual([]);
});

it("不向模型投递不支持的扩展名或伪装成文本的内容", async () => {
	const { root, raw } = await fixture();
	const round = await createNodeKnowledgeRound(root);
	for (const item of [
		await raw("one.pdf", "text"),
		await raw("two.txt", "binary\0"),
		await raw("three.md", "%PDF-1.4"),
	]) {
		await expect(round.read(item.source, item.request)).rejects.toThrow();
		await expect(round.write(item.source, item.page, now, signal)).rejects.toBeInstanceOf(NodeKnowledgeWriteRejected);
	}
	expect((await scanWikiPages(root)).pages).toEqual([]);
});

it("已派发给原写页器的失败不是派发前拒绝，后续请求不再复用未知索引", async () => {
	const { root, raw } = await fixture();
	const { source, page } = await raw("input.txt", "原文");
	const round = await createNodeKnowledgeRound(root);
	// 空标题由底层序列化器在已创建目标目录后拒绝，不得标记成已知未派发。
	await expect(round.write(source, { ...page, title: "" }, now, signal)).rejects.not.toBeInstanceOf(
		NodeKnowledgeWriteRejected,
	);
	expect(await realpath(dirname(round.resolveAbsolutePath(page.path)))).toBe(
		dirname(round.resolveAbsolutePath(page.path)),
	);
	await expect(round.write(source, page, now, signal)).rejects.toBeInstanceOf(NodeKnowledgeWriteRejected);
	expect((await scanWikiPages(root)).pages).toEqual([]);
});

it("不接受换源、伪造旧页、旧哈希或排队中撤销的许可", async () => {
	const { root, raw } = await fixture();
	const before = await raw("one.md", "original");
	const initial = await createNodeKnowledgeRound(root);
	const { id } = await initial.write(before.source, before.page, now, signal);
	const after = await raw("one.md", "edited");
	const other = await raw("two.md", "edited");
	const source = { ...after.source, id, oldHash: before.source.source_hash };
	const page = { ...after.page, id };
	const round = await createNodeKnowledgeRound(root);
	for (const forged of [
		{ source: "other" },
		{ source_hash: source.oldHash },
		{ source_path: other.source.source_path },
		{ id: undefined },
	]) {
		await expect(round.write(source, { ...page, ...forged }, now, signal)).rejects.toBeInstanceOf(
			NodeKnowledgeWriteRejected,
		);
	}
	for (const forged of [
		{ ...source, oldHash: hashContent("wrong hash") },
		{ ...source, ...other.source },
	]) {
		await expect(
			round.write(forged, { ...page, source_path: forged.source_path }, now, signal),
		).rejects.toBeInstanceOf(NodeKnowledgeWriteRejected);
	}
	const stop = new AbortController();
	const first = round.write(other.source, other.page, now, signal);
	const waiting = round.write(source, page, now, stop.signal);
	stop.abort();
	await first;
	await expect(waiting).rejects.toBeInstanceOf(NodeKnowledgeWriteRejected);
	expect((await scanWikiPages(root)).pages.find((item) => item.frontmatter.id === id)?.body).toBe("original");
	const target = round.resolveAbsolutePath(before.page.path);
	const changed = (await readFile(target, "utf8")).replace(source.oldHash, hashContent("replaced"));
	await writeFile(target, changed);
	await expect(round.write(source, page, now, signal)).rejects.toBeInstanceOf(NodeKnowledgeWriteRejected);
	expect(await readFile(target, "utf8")).toBe(changed);
});

it("拒绝越界、别名、坏页、目录链接及多硬链接，不覆盖其他文件", async () => {
	const { root, raw, wiki } = await fixture();
	const { source, page, path, request } = await raw("input.txt", "原文");
	const outside = join(root, "other");
	await mkdir(outside);
	await symlink(outside, join(wiki, "alias"), process.platform === "win32" ? "junction" : "dir");
	const damaged = join(wiki, "bad.md");
	await writeFile(damaged, "unrelated");
	const round = await createNodeKnowledgeRound(root);
	for (const target of [
		"../outside.md",
		"a/../b.md",
		"C:/other.md",
		"a\\b.md",
		"a./b.md",
		"bad.md",
		"alias/result.md",
		"aux.md",
	]) {
		await expect(round.write(source, { ...page, path: target }, now, signal)).rejects.toBeInstanceOf(
			NodeKnowledgeWriteRejected,
		);
	}
	await link(path, join(outside, "copy"));
	await expect(round.read(source, request)).rejects.toThrow();
	await expect(round.write(source, page, now, signal)).rejects.toBeInstanceOf(NodeKnowledgeWriteRejected);
	expect(await readFile(damaged, "utf8")).toBe("unrelated");
	await expect(readFile(join(outside, "result.md"))).rejects.toMatchObject({ code: "ENOENT" });
});
