import { isAbsolute, join, relative, sep } from "node:path";
import type { UserMessage } from "@pi-square/ai";
import type { RuntimeInputRequestPreparer } from "@pi-square/runtime-core/kernel";
import { z } from "zod";
import { workspacePath } from "./workspace-tools.js";

// 粘贴时新会话尚没有 ID，图片会留在 draft 桶。路径只用于匹配文本，不在 Worker 打开文件。
export function projectImages(root: string, family: string, parent?: string) {
	const prefixes = ["draft", family, ...(parent && parent !== family ? [parent] : [])].map(
		(bucket) => `${join(root, bucket).replaceAll("\\", "/")}/`,
	);
	const name = /^[a-zA-Z0-9._-]+\.(?:png|jpg|gif|webp|bmp|ico|svg)$/i;
	const reference = z.strictObject({
		kind: z.literal("image"),
		path: z.string().transform((value, context) => {
			const path = value.replaceAll("\\", "/");
			const prefix = prefixes.find((candidate) => path.startsWith(candidate));
			if (prefix && name.test(path.slice(prefix.length))) return path.slice(prefix.length);
			context.addIssue({ code: "custom", message: "Invalid local image reference" });
			return z.NEVER;
		}),
	});
	// 重开和摘要的原始消息也有路径；不能只裁剪当前输入附带的隐藏上下文。
	function redact(text: string) {
		for (const prefix of prefixes) {
			text = text.replaceAll(prefix, "local-image:");
			if (sep === "\\") {
				const native = prefix.replaceAll("/", sep);
				text = text.replaceAll(native, "local-image:").replaceAll(native.replaceAll(sep, "\\\\"), "local-image:");
			}
		}
		return text;
	}
	function project(message: UserMessage): UserMessage {
		return {
			...message,
			content:
				typeof message.content === "string"
					? redact(message.content)
					: message.content.map((part) => (part.type === "text" ? { ...part, text: redact(part.text) } : part)),
		};
	}
	return { reference, project };
}

export function attachmentPolicy(cwd: string, workspace: boolean, images?: ReturnType<typeof projectImages>) {
	const file = z.strictObject({
		kind: z.literal("file"),
		path: z
			.string()
			.refine(isAbsolute)
			.transform((path) => relative(cwd, path).split(sep).join("/"))
			.pipe(workspacePath),
	});
	const references = z.array(images ? (workspace ? z.union([file, images.reference]) : images.reference) : file);
	function prepare(preparer: RuntimeInputRequestPreparer | undefined): RuntimeInputRequestPreparer {
		if (!preparer) throw new Error("Missing project input preparer");
		return {
			prepare(request, context) {
				const payload = request.payload;
				if (!payload || typeof payload !== "object" || !("attachments" in payload))
					return preparer.prepare(request, context);
				const { attachments, ...rest } = payload;
				const refs = references.parse(attachments);
				const files = refs.filter((item) => item.kind === "file");
				const local = refs.filter((item) => item.kind === "image");
				const lines: string[] = [];
				if (files.length)
					lines.push(
						`User-selected project file references (relative to the project root; use read_project_file only when necessary): ${JSON.stringify(files)}`,
					);
				if (local.length)
					lines.push(
						`Local image references only; image contents are not available. Do not infer their contents or read them as project files: ${JSON.stringify(local)}`,
					);
				const content = lines.join("\n");
				return preparer.prepare(
					{
						...request,
						payload: {
							...rest,
							...(content && {
								context: [{ type: "project_files", content, modelVisible: true, display: false }],
							}),
						},
					},
					context,
				);
			},
		};
	}
	return { references, prepare };
}
