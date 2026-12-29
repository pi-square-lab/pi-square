import { lstatSync } from "node:fs";
import { join } from "node:path";
import { RuntimeToolExecutionError } from "@pi-square/runtime-core/kernel";
import { createLocalMutationHost, type NodeFileReadSession } from "@pi-square/runtime-node/coding";
import type { DurableProcessScope, OperationOutcome } from "@pi-square/runtime-node/durable";
import { managedRead } from "./managed-read.js";

function revision(path: string) {
	const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
	if (!stat?.isFile() || !stat.ino || stat.nlink !== 1n || stat.size > 16384n) return;
	return [stat.dev, stat.ino, stat.birthtimeNs, stat.ctimeNs, stat.mtimeNs, stat.size].join(":");
}

/** 只在当前挂接内持有最近成功读取的完整 UTF-8 原文。不能从物理收据重放、模型历史或新建操作恢复。 */
export function workspaceEdits(files: NodeFileReadSession, session: DurableProcessScope) {
	const { family: sessionId, cwd } = session;
	const writes = createLocalMutationHost(cwd, files, true);
	const versions = new Map<string, { revision: string; text: string }>();

	function reader(file: string): ReturnType<typeof managedRead> {
		const path = join(cwd, file);
		let text: string | undefined;
		let complete = false;
		// 捕获同一 S1 读取实际返回的字节，不把带行号、降级编码或截断后的文本当成原件。
		const observed: NodeFileReadSession = {
			...files,
			sandbox: {
				...files.sandbox,
				async readSource(absolute, request) {
					const result = await files.sandbox.readSource(absolute, request);
					if (Buffer.isBuffer(result) && result.length <= 16384) {
						const value = result.toString();
						if (Buffer.from(value).equals(result) && !/[^\t\r\n\P{Cc}]/u.test(value)) text = value;
					}
					return result;
				},
				async processRead(request, process) {
					const result = await files.sandbox.processRead(request, process);
					// 只接受原 text 分支的完整回执；二进制提示、媒体摘要没有行数，截断片段另带 truncation。
					const { details } = result;
					complete =
						!!details &&
						typeof details === "object" &&
						"totalLines" in details &&
						typeof details.totalLines === "number" &&
						!("truncation" in details);
					return result;
				},
			},
		};
		const source = managedRead(observed, session, file);
		return {
			prepare: source.prepare,
			async execute(key, signal) {
				const before = revision(path);
				const result = await source.execute(key, signal);
				if (
					typeof result === "string" &&
					before &&
					text !== undefined &&
					!signal.aborted &&
					complete &&
					before === revision(path)
				) {
					versions.delete(file);
					// 挂接内最多保留约 1 MiB 原始材料，淘汰后须重新读取。
					if (versions.size >= 64) versions.delete(versions.keys().next().value!);
					versions.set(file, { revision: before, text });
				}
				return result;
			},
		};
	}

	async function prepare(
		file: string,
		edit: { oldText: string; newText: string },
		signal: AbortSignal,
	): Promise<PreparedEdit | undefined> {
		const path = join(cwd, file);
		const original = versions.get(file);
		if (!original || revision(path) !== original.revision) return;
		const { text } = original;
		const { oldText, newText } = edit;
		const offset = text.indexOf(oldText);
		// lastIndexOf 同时排除重叠匹配；切片拼接不解释替换串中的 $&、$1 等字符。
		if (offset < 0 || offset !== text.lastIndexOf(oldText)) return;
		const replacement = text.slice(0, offset) + newText + text.slice(offset + oldText.length);
		const permit = await writes.prepareWrite(file, cwd, sessionId, signal);
		const { allowed, targetPath, targetBoundary } = permit.access;
		if (!allowed || targetPath !== path || targetBoundary !== path || revision(path) !== original.revision) return;
		return async (active, verify) => {
			if (versions.get(file) !== original) return { status: "failed" };
			versions.delete(file);
			let publishing = false;
			try {
				return await permit.run(
					async () => {
						const io = writes.bindOperations({ sessionId, signal: active });
						const bytes = await io.readFile(path);
						if (!Buffer.from(text).equals(bytes)) return { status: "failed" as const };
						publishing = true;
						await io.writeFile(path, replacement, bytes);
						return "edited";
					},
					() => !active.aborted && verify() && revision(path) === original.revision,
				);
			} catch (error) {
				// 发布后的未知故障必须由 OperationHost 保留未决，不能按未写入重试。
				if (
					!publishing ||
					(error instanceof RuntimeToolExecutionError && error.details.code === "file_revision_conflict")
				)
					return { status: "failed" };
				throw error;
			}
		};
	}
	return { reader, prepare, close: () => versions.clear() };
}

export type PreparedEdit = (signal: AbortSignal, verify: () => boolean) => Promise<OperationOutcome | string>;
