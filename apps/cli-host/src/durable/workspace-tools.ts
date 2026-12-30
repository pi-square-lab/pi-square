import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { Type } from "@pi-square/ai";
import type { RuntimeToolDefinition } from "@pi-square/runtime-core/kernel";
import { operationDigest } from "@pi-square/runtime-node/durable";
import { z } from "zod";
import { assertCliStorageRoot, isRetiredPathSegment } from "../storage-root.js";

// 审批和重开都要绑定到原目录对象，而不只校验同名路径。
export function boundFileDigest(cwd: string, file: string) {
	assertCliStorageRoot(cwd);
	const root = lstatSync(cwd, { bigint: true });
	if (!root.isDirectory() || !root.ino || realpathSync.native(cwd) !== cwd) throw new Error("Invalid project root");
	return createHash("sha256")
		.update(JSON.stringify([cwd, file, String(root.dev), String(root.ino), String(root.birthtimeNs)]))
		.digest("hex");
}

export function workspaceIdentity(cwd: string) {
	return boundFileDigest(cwd, "desktop-workspace-v1");
}

// 只使用单一可显示、可比较的相对表示，拒绝 UNC、盘符、ADS、设备名及 Windows 末尾折叠。
function validPart(part: string) {
	return (
		part.length <= 255 &&
		!isRetiredPathSegment(part) &&
		/^[\p{L}\p{N}_-][\p{L}\p{N}_. ()-]*$/u.test(part) &&
		!/[. ]$| \./.test(part) &&
		!/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part.normalize("NFKC")) &&
		!/(?:^|[._ -])(?:credentials?|secrets?|tokens?|passwords?|private[ _-]?key|api[ _-]?key|id_rsa|id_ed25519|id_ecdsa|id_dsa|env)(?:[._ -]|$)/i.test(
			part,
		) &&
		!/^physical-operations(?:\.|$)|\.(?:pi|sqlite3?|db|pem|p12|pfx|key|jks|kdbx)(?:-|$)/i.test(part)
	);
}
export const workspacePath = z
	.string()
	.max(1024)
	.refine((value) => value.split("/").every(validPart));
const readInput = z.strictObject({ path: workspacePath });
const text = z
	.string()
	.max(4096)
	.refine((value) => !value.includes("\0") && Buffer.from(value).toString() === value);
const createInput = readInput.extend({ content: text.min(1) });
const editInput = readInput
	.extend({ oldText: text.min(1), newText: text })
	.refine(({ oldText, newText }) => oldText !== newText);
const commandInput = z.strictObject({
	command: text.min(1).refine((value) => !!value.trim()),
	timeout: z.number().int().min(1).max(45),
});
const read = "read_project_file";
const create = "create_project_file";
export const editTool = "edit_project_file";
export const commandTool = "run_project_command";
export const backgroundCommandTool = "start_project_command";
const inputs = {
	[read]: readInput,
	[create]: createInput,
	[editTool]: editInput,
	[commandTool]: commandInput,
	[backgroundCommandTool]: commandInput,
};
const names = [read, create, editTool, commandTool, backgroundCommandTool] as const;

export function workspaceTools(identity: string, editable?: true, command?: true, background?: true) {
	const tools = new Map<
		string,
		{ target: string; definition: RuntimeToolDefinition; accepts(input: unknown): boolean }
	>();
	const path = Type.String({
		maxLength: 1024,
		description: "Project-relative path, using / between folders. No hidden or sensitive paths.",
	});
	const commandSchema = Type.Object(
		{ command: Type.String({ minLength: 1, maxLength: 4096 }), timeout: Type.Integer({ minimum: 1, maximum: 45 }) },
		{ additionalProperties: false },
	);
	const details = {
		[read]: {
			label: "Read project file",
			description: "Read a project text file after approval (up to 16 KiB of output).",
			inputSchema: Type.Object({ path }, { additionalProperties: false }),
		},
		[create]: {
			label: "Create project file",
			description:
				"Create a new UTF-8 project file after approval. Never overwrites. The complete JSON arguments must fit 4096 characters.",
			inputSchema: Type.Object(
				{ path, content: Type.String({ minLength: 1, maxLength: 4096 }) },
				{ additionalProperties: false },
			),
		},
		[commandTool]: {
			label: "Run project command",
			description:
				"Run a foreground PowerShell command at the project root after individual approval. The Windows sandbox allows project writes, not network access. No background tasks. Timeout is in seconds (1–45); output is limited to 16 KiB. The complete JSON arguments must fit 4096 characters.",
			inputSchema: commandSchema,
		},
		[backgroundCommandTool]: {
			label: "Start background project command",
			description:
				"Request one individually approved background PowerShell command in the Windows project sandbox (1–45 seconds, no network). A ticket means accepted, not completed. Only the local user can inspect the output. Do not retry or assume success. Closing the session stops the command.",
			inputSchema: commandSchema,
		},
		[editTool]: {
			label: "Edit project file",
			description:
				"After reading the current UTF-8 file, replace one exact, unique oldText with newText after approval. Omit line numbers, preserve whitespace and line endings. Read again after editing or reopening. The complete JSON arguments must fit 4096 characters.",
			inputSchema: Type.Object(
				{
					path,
					oldText: Type.String({ minLength: 1, maxLength: 4096 }),
					newText: Type.String({ maxLength: 4096 }),
				},
				{ additionalProperties: false },
			),
		},
	};
	for (const name of names) {
		if (
			(name === editTool && !editable) ||
			(name === commandTool && !command) ||
			(name === backgroundCommandTool && (!command || !background))
		)
			continue;
		tools.set(name, {
			target: `workspace:${name}:${identity}`,
			definition: {
				name,
				...details[name],
				async execute() {
					throw new Error("Direct workspace access unavailable");
				},
			},
			accepts: (input) => inputs[name].safeParse(input).success && JSON.stringify(input).length <= 4096,
		});
	}
	return tools;
}

/** 主进程不打开文件。目标的实际修订和读写许可由 Host 在申请审批前固定。 */
export function workspaceApproval(
	cwd: string,
	item: { target: string; digest: string; preview?: string },
):
	| {
			toolName: string;
			path: string;
			content?: string;
			edit?: { oldText: string; newText: string };
			command?: z.infer<typeof commandInput>;
			background?: true;
	  }
	| undefined {
	if (!item.preview || item.preview.length > 4096) return;
	try {
		const input: unknown = JSON.parse(item.preview);
		if (JSON.stringify(input) !== item.preview || operationDigest(input) !== item.digest) return;
		const identity = workspaceIdentity(cwd);
		for (const name of names) {
			if (item.target !== `workspace:${name}:${identity}`) continue;
			if (name === commandTool || name === backgroundCommandTool)
				return {
					toolName: name,
					path: ".",
					command: commandInput.parse(input),
					...(name === backgroundCommandTool && { background: true as const }),
				};
			if (name === editTool) {
				const { path, oldText, newText } = editInput.parse(input);
				return { toolName: name, path, edit: { oldText, newText } };
			}
			return { toolName: name, ...inputs[name].parse(input) };
		}
	} catch {
		// 不可解析的预览或已撤销的根目录不进入审批界面。
		return undefined;
	}
}
