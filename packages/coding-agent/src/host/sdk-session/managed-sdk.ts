import type { CodingAgentSessionCatalog, CreateCodingAgentSessionResult } from "../../public-api/sdk/index.js";
import { createCodingAgentHostFromSessionFactory } from "../coding-agent-host.js";
import { type CreateCodingAgentProductSessionOptions, createCodingAgentProductSession } from "./product-session.js";

export type CreateCodingAgentSessionOptions = CreateCodingAgentProductSessionOptions;
export type CodingAgentSessionStorageTarget = CreateCodingAgentSessionOptions["storage"];
export interface CodingAgentHost {
	createSession(options: CreateCodingAgentSessionOptions): Promise<CreateCodingAgentSessionResult>;
	close(): Promise<void>;
}

async function open(
	options: CreateCodingAgentSessionOptions,
	onClosed?: () => void,
): Promise<CreateCodingAgentSessionResult> {
	const { session } = await createCodingAgentProductSession(options, onClosed);
	return { session, diagnostics: [] };
}

export function createCodingAgentSession(options: CreateCodingAgentSessionOptions) {
	return open(options);
}

export function createCodingAgentHost(): CodingAgentHost {
	return createCodingAgentHostFromSessionFactory<CreateCodingAgentSessionOptions>((options, lifecycle) =>
		open(options, lifecycle.onClosed),
	);
}

export interface CreateCodingAgentSessionCatalogOptions {
	readonly cwd: string;
	readonly conversationDir: string;
	readonly directory: CreateCodingAgentSessionOptions["directory"];
}

/** 只投影受信目录当前仍认领的行，不从磁盘查找其他格式或将宿主私有字段交给调用方。 */
export function createCodingAgentSessionCatalog(
	options: CreateCodingAgentSessionCatalogOptions,
): CodingAgentSessionCatalog {
	if (!options?.directory?.catalog || !options.cwd?.trim() || !options.conversationDir?.trim())
		throw new Error("Missing SDK product directory");
	const { directory, cwd, conversationDir } = options;
	function identity(path: string) {
		if (!path || path.trim() !== path || path.toLowerCase().endsWith(".jsonl")) return;
		const id = directory.resolveSessionId(conversationDir, path);
		if (id && directory.resolveSessionPath(conversationDir, id) === path) return id;
	}
	async function list() {
		const rows = await directory.catalog.listSessions(cwd, conversationDir);
		const owned = new Set<string>();
		for (const { id, path, cwd: project } of rows) {
			if (id && project === cwd && identity(path) === id && (await directory.catalog.ownsSession(path)))
				owned.add(path);
		}
		// 异步查询期间可能撤权；同步投影前再查一次。父路径须独立出现在可见集合中。
		const visible = rows.filter(
			({ id, path, cwd: project }) => project === cwd && owned.has(path) && identity(path) === id,
		);
		const paths = new Set(visible.map((row) => row.path));
		return visible.map(
			({ id, path, firstMessage, modifiedAt, name, lastMessagePreview, parentSessionPath, parentEntryId }) => ({
				id,
				path,
				cwd,
				firstMessage,
				modifiedAt,
				...(name !== undefined && { name }),
				...(lastMessagePreview !== undefined && { lastMessagePreview }),
				...(parentSessionPath && paths.has(parentSessionPath) && { parentSessionPath, parentEntryId }),
			}),
		);
	}
	return { list, findRecent: async () => (await list())[0] };
}
