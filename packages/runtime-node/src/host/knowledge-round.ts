import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { RuntimeToolExecutionRequest, RuntimeToolResult } from "@pi-square/runtime-core/kernel";
import {
	createKnowledgePageWriter,
	hashContent,
	parseWikiPage,
	rawsDir,
	scanWikiPages,
	type WritePageRequest,
	type WritePageResult,
	wikiDir,
} from "@pi-square/runtime-knowledge";
import { createAsyncExecutionGate } from "@pi-square/runtime-tools";
import { createNodeFileReadSession } from "../coding/tools/read/file-read-session.js";
import { detectSupportedImageMimeTypeFromBuffer, IMAGE_SNIFF_BYTES } from "../coding/tools/read/image-mime.js";
import { hasPdfMagic } from "../coding/tools/read/pdf-read.js";
import { bindWorkspace } from "../coding/tools/read/read-local-file.js";
import { createReadTool, type ReadToolInput } from "../coding/tools/read/read-tool.js";
import { countControlBytes, ReadWindow } from "../coding/tools/read/read-window.js";
import { createNodeKnowledgeRuntime, type NodeKnowledgeRuntime } from "./knowledge-runtime.js";

/** 由宿主从本轮 diff 绑定，不从工具参数或模型正文推导。 */
export interface NodeKnowledgeSource {
	readonly source: string;
	readonly source_path: string;
	readonly source_hash: string;
	readonly id?: string;
	readonly oldHash?: string;
}

/** 只在尚未向写页器派发时抛出。其他写入异常不能证明页面未发布。 */
export class NodeKnowledgeWriteRejected extends Error {
	constructor(cause: unknown) {
		super("Knowledge page write rejected before dispatch", { cause });
	}
}

function requireValid(valid: boolean): asserts valid {
	if (!valid) throw new Error("Invalid knowledge binding");
}

// 写页器接受 POSIX 相对路径。在归一化之前排除路径穿越、盘符、设备名及 Windows 别名。
function validatePath(path: string) {
	for (const part of path.split("/")) {
		requireValid(
			!!part &&
				!part.startsWith(".") &&
				!part.endsWith(".") &&
				part.trim() === part &&
				!/[\\:*?"<>|]/.test(part) &&
				!Array.from(part).some((char) => char.charCodeAt(0) < 32) &&
				!/^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(\.|$)/i.test(part),
		);
	}
}

function rawPath(raws: string, source: NodeKnowledgeSource) {
	const { source_path: path, source_hash: hash, id, oldHash } = source;
	validatePath(path);
	requireValid(
		path.includes("/") &&
			path.split("/")[0] === source.source &&
			/\.(txt|md)$/i.test(path) &&
			/^[a-f0-9]{64}$/.test(hash),
	);
	requireValid(
		id === undefined
			? oldHash === undefined
			: !!id.trim() && !!oldHash && /^[a-f0-9]{64}$/.test(oldHash) && oldHash !== hash,
	);
	return join(raws, path);
}

async function sourceBytes(raws: string, source: NodeKnowledgeSource, sessionId: string, signal: AbortSignal) {
	const path = rawPath(raws, source);
	const files = createNodeFileReadSession({ cwd: raws, sessionId });
	try {
		const grant = await files.prepareRead(path, raws, sessionId, signal);
		const { allowed, targetBoundary, targetPath } = grant.access;
		requireValid(allowed && targetPath === path && targetBoundary === path);
		// 不把工具的 offset/limit 传给磁盘层：校验整份原字节，再从同一份数据产生模型读窗。
		const bytes = await grant.run(() => files.sandbox.readSource(path, { sessionId, signal, requestedPath: path }));
		requireValid(Buffer.isBuffer(bytes) && hashContent(bytes) === source.source_hash);
		requireValid(
			countControlBytes(bytes) <= bytes.length * 0.3 &&
				!hasPdfMagic(bytes) &&
				!(await detectSupportedImageMimeTypeFromBuffer(bytes.subarray(0, IMAGE_SNIFF_BYTES))),
		);
		signal.throwIfAborted();
		return bytes;
	} finally {
		files.dispose();
	}
}

// 对每段做 lstat，悬空链接不是空闲目标，不能跟随父目录链接去写另一个位置。
async function occupied(wiki: string, path: string) {
	let target = wiki;
	const parts = path.split("/");
	for (const [index, part] of parts.entries()) {
		target = join(target, part);
		let stat: Stats;
		try {
			stat = await lstat(target);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
			throw error;
		}
		requireValid(index < parts.length - 1 ? stat.isDirectory() : stat.isFile() && stat.nlink === 1);
		requireValid((await realpath(target)) === target);
	}
	return true;
}

/** 每个明确授权的本机文本加工轮只创建一次，跨批共用原写页器。 */
export async function createNodeKnowledgeRound(root: string) {
	const raws = rawsDir(root);
	const wiki = wikiDir(root);
	requireValid(resolve(root) === root && !root.startsWith("\\\\") && (await realpath(root)) === root);
	const verifyRaws = bindWorkspace(raws);
	const verifyWiki = bindWorkspace(wiki);
	requireValid(!!verifyRaws && !!verifyWiki);
	requireValid((await verifyRaws()) === raws && (await verifyWiki()) === wiki);
	const { query } = createNodeKnowledgeRuntime(root);
	const { pages } = await scanWikiPages(root);
	const writer = await createKnowledgePageWriter(root);
	const owners = new Map(pages.map(({ path, frontmatter }) => [path, frontmatter.id]));
	const sources = new Map(pages.map(({ path, frontmatter }) => [frontmatter.source_path, path]));
	requireValid(new Set(owners.values()).size === pages.length && sources.size === pages.length);
	// 校验和选路必须一起串行；仅靠 writer 内部的提交锁无法保护相邻批次的空闲路径检查。
	const writes = createAsyncExecutionGate(1);
	let uncertain = false;

	function resolveAbsolutePath(relative: string) {
		validatePath(relative);
		return join(wiki, relative);
	}

	async function selectPath(source: NodeKnowledgeSource, target: string) {
		validatePath(target);
		const original = sources.get(source.source_path);
		if (source.id) {
			requireValid(original !== undefined && owners.get(original) === source.id);
			validatePath(original);
			requireValid(await occupied(wiki, original));
			const { frontmatter: page } = parseWikiPage(await readFile(resolveAbsolutePath(original), "utf8"));
			requireValid(
				page.id === source.id &&
					page.source === source.source &&
					page.source_path === source.source_path &&
					page.source_hash === source.oldHash &&
					page.orphaned_at === null,
			);
			return original;
		}
		requireValid(original === undefined);
		const base = target.endsWith(".md") ? target.slice(0, -3) : target;
		for (let n = 1; ; n++) {
			const candidate = `${base}${n === 1 ? "" : `-${n}`}.md`;
			const owner = owners.get(candidate);
			if (!(await occupied(wiki, candidate))) {
				requireValid(owner === undefined);
				return candidate;
			}
			// 只对原索引中仍可确认的合法页让位，不能绕过损坏页或未登记文件。
			requireValid(owner !== undefined);
			const { frontmatter } = parseWikiPage(await readFile(resolveAbsolutePath(candidate), "utf8"));
			requireValid(frontmatter.id === owner);
		}
	}

	return {
		query: {
			async listAvailableTags() {
				await verifyWiki();
				return query.listAvailableTags();
			},
			async queryByTags(input) {
				await verifyWiki();
				return query.queryByTags(input);
			},
		} satisfies NodeKnowledgeRuntime["query"],
		resolveAbsolutePath,
		async read(
			source: NodeKnowledgeSource,
			request: RuntimeToolExecutionRequest<ReadToolInput>,
		): Promise<RuntimeToolResult> {
			const { sessionId, signal } = request;
			const input = { ...request.input };
			const bound = { ...source };
			requireValid(input.path === rawPath(raws, bound));
			await verifyRaws();
			return createReadTool(raws, {
				async readSource(path, { range }) {
					requireValid(path === input.path);
					const bytes = await sourceBytes(raws, bound, sessionId, signal);
					await verifyRaws();
					const window = new ReadWindow(range);
					window.push(bytes);
					return window.finish();
				},
			}).execute({ ...request, sessionId, signal, input });
		},
		async write(
			source: NodeKnowledgeSource,
			input: WritePageRequest,
			now: string,
			signal: AbortSignal,
		): Promise<WritePageResult> {
			const bound = { ...source };
			const page = structuredClone(input);
			return writes.run(async () => {
				try {
					signal.throwIfAborted();
					requireValid(
						!uncertain &&
							bound.source === page.source &&
							bound.source_path === page.source_path &&
							bound.source_hash === page.source_hash &&
							bound.id === page.id,
					);
					await verifyRaws();
					await sourceBytes(raws, bound, randomUUID(), signal);
					await verifyWiki();
					page.path = await selectPath(bound, page.path);
					await verifyRaws();
					await verifyWiki();
					signal.throwIfAborted();
				} catch (cause) {
					throw new NodeKnowledgeWriteRejected(cause);
				}
				// 派发后不再将失败或取消解释成未写入，也不允许后继请求使用可能过期的索引。
				uncertain = true;
				const result = await writer.write(page, now);
				requireValid(result.path === page.path && (bound.id ? result.id === bound.id : result.action === "create"));
				owners.set(result.path, result.id);
				sources.set(bound.source_path, result.path);
				uncertain = false;
				return result;
			});
		},
	};
}
