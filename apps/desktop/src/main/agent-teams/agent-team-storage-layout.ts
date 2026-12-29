import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, writeFile } from "node:fs/promises";
import { isAbsolute, join, parse, sep } from "node:path";

export const AGENT_TEAM_STORAGE_LAYOUT_VERSION = 2;
export const AGENT_TEAM_TEAMS_DIRECTORY = "teams";
export const AGENT_TEAM_AGENTS_DIRECTORY = "agents";
export const AGENT_TEAM_SESSION_WORKSPACES_DIRECTORY = "session-workspaces";

export interface AgentTeamStorageIndex {
	readonly product: "pi-square";
	readonly schemaVersion: 1;
	readonly revision: number;
	readonly layoutVersion: typeof AGENT_TEAM_STORAGE_LAYOUT_VERSION;
	readonly teams: Readonly<Record<string, string>>;
	readonly agents: Readonly<Record<string, string>>;
}

const RESERVED_DIRECTORY = /^\.?tengen2?(?:data)?(?:[._-]|$)/iu;

function idDigest(id: string): string {
	return createHash("sha256").update(id, "utf8").digest("hex").slice(0, 10);
}

/** 目录名只在首次创建时选取。重命名后仍根据原来的 slug 和不可变 id 的摘要定位。 */
export function createAgentTeamStorageKey(name: string, id: string): string {
	const words = name
		.normalize("NFKC")
		.match(/[\p{L}\p{N}]+/gu)
		?.join("-")
		.toLocaleLowerCase("en-US");
	const slug = [...(words || "resource")].slice(0, 48).join("");
	return `${RESERVED_DIRECTORY.test(slug) ? "resource" : slug}--${idDigest(id)}`;
}

export function memberAssignmentFileName(memberId: string, handle: string): string {
	return `${createAgentTeamStorageKey(handle, memberId)}.md`;
}

export function agentTeamDefinitionsRoot(root: string): string {
	return join(root, AGENT_TEAM_TEAMS_DIRECTORY);
}

export function agentTeamAgentsRoot(root: string): string {
	return join(root, AGENT_TEAM_AGENTS_DIRECTORY);
}

export function teamDefinitionPath(root: string, directory: string): string {
	return join(agentTeamDefinitionsRoot(root), assertStorageSegment(directory));
}

export function agentDefinitionPath(root: string, directory: string): string {
	return join(agentTeamAgentsRoot(root), assertStorageSegment(directory));
}

export function teamSessionWorkspacePath(root: string, teamDirectory: string, workspaceDirectory: string): string {
	return join(
		root,
		AGENT_TEAM_SESSION_WORKSPACES_DIRECTORY,
		assertStorageSegment(teamDirectory),
		assertStorageSegment(workspaceDirectory),
	);
}

function assertStorageSegment(segment: string): string {
	if (!segment || /[\\/:\0]|[. ]$/u.test(segment) || (process.platform === "win32" && /~\d+(?:\.|$)/u.test(segment))) {
		throw new Error("Invalid Agent Team storage path");
	}
	return segment;
}

export function assertTeamResourceId(id: string): void {
	if (!/^[a-z0-9_-]+$/iu.test(id) || Object.hasOwn(Object.prototype, id))
		throw new Error("Invalid Agent Team storage identity");
}

async function inspect(path: string) {
	try {
		return await lstat(path, { bigint: true });
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
		throw error;
	}
}

/** 逐段验证，不跟随目录联接；只有显式初始化时才创建缺失目录。 */
export async function checkTeamDirectory(path: string, create = false): Promise<boolean> {
	let current = parse(path).root;
	if (!isAbsolute(path) || path === current) throw new Error("Invalid Agent Team storage path");
	const parts = path.slice(current.length).split(sep === "\\" ? /[\\/]/u : "/");
	for (const part of parts) {
		assertStorageSegment(part);
		if (RESERVED_DIRECTORY.test(part)) throw new Error("Invalid Agent Team storage path");
	}
	for (const part of parts) {
		current = join(current, part);
		let stat = await inspect(current);
		if (!stat && create) {
			await mkdir(current, { recursive: true, mode: 0o700 });
			stat = await inspect(current);
		}
		if (!stat) return false;
		if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Invalid Agent Team storage directory");
	}
	return true;
}

/** 目录由调用方验证；读正文前再核对单链文件与已打开的描述符。 */
export async function readTeamStorageFile(path: string): Promise<string> {
	const stat = await inspect(path);
	if (!stat) throw Object.assign(new Error("Missing Agent Team storage file"), { code: "ENOENT" });
	if (!stat.isFile() || stat.nlink !== 1n) throw new Error("Invalid Agent Team storage file");
	const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
	try {
		const actual = await handle.stat({ bigint: true });
		if (!actual.isFile() || actual.nlink !== 1n || stat.dev !== actual.dev || stat.ino !== actual.ino) {
			throw new Error("Changed Agent Team storage file");
		}
		return await handle.readFile("utf8");
	} finally {
		await handle.close();
	}
}

export async function readTeamStorageJson(path: string): Promise<Record<string, unknown>> {
	const text = await readTeamStorageFile(path);
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch {
		// JSON.parse 的原始错误可能带出未验证的文件正文。
		throw new Error("Invalid Agent Team storage JSON");
	}
	if (!isRecord(data)) throw new Error("Invalid Agent Team storage JSON");
	return data;
}

/** 非空目录没有当前产品的索引时不接管，不查找其他定义、工作区或会话。 */
export async function openAgentTeamStorage(root: string): Promise<AgentTeamStorageIndex> {
	await checkTeamDirectory(root, true);
	const path = join(root, "index.json");
	if (!(await inspect(path)) && (await readdir(root)).length === 0) {
		const empty: AgentTeamStorageIndex = {
			product: "pi-square",
			schemaVersion: 1,
			revision: 1,
			layoutVersion: AGENT_TEAM_STORAGE_LAYOUT_VERSION,
			teams: {},
			agents: {},
		};
		await writeFile(path, `${JSON.stringify(empty)}\n`, { flag: "wx", mode: 0o600 });
	}
	return readAgentTeamStorageIndex(root);
}

export async function readAgentTeamStorageIndex(root: string): Promise<AgentTeamStorageIndex> {
	await checkTeamDirectory(root);
	const value = await readTeamStorageJson(join(root, "index.json"));
	if (
		value.product !== "pi-square" ||
		value.layoutVersion !== AGENT_TEAM_STORAGE_LAYOUT_VERSION ||
		value.schemaVersion !== 1 ||
		typeof value.revision !== "number" ||
		!Number.isSafeInteger(value.revision) ||
		value.revision < 0
	)
		throw new Error("Invalid Agent Team storage index");
	return {
		product: value.product,
		schemaVersion: value.schemaVersion,
		revision: value.revision,
		layoutVersion: value.layoutVersion,
		teams: parseDirectoryMap(value.teams),
		agents: parseDirectoryMap(value.agents),
	};
}

function parseDirectoryMap(value: unknown): Record<string, string> {
	if (!isRecord(value)) throw new Error("Invalid Agent Team storage directory map");
	const result: Record<string, string> = {};
	const directories = new Set<string>();
	for (const [id, directory] of Object.entries(value)) {
		assertTeamResourceId(id);
		if (
			typeof directory !== "string" ||
			!/^[\p{L}\p{M}\p{N}-]{1,48}--[a-f0-9]{10}$/u.test(directory) ||
			!directory.endsWith(`--${idDigest(id)}`)
		) {
			throw new Error("Invalid Agent Team storage directory");
		}
		const normalized = directory.toLocaleLowerCase("en-US");
		if (directories.has(normalized)) throw new Error("Duplicate Agent Team storage directory");
		directories.add(normalized);
		result[id] = directory;
	}
	return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
