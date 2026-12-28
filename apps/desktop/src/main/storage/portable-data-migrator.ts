import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import {
	fromPortableTengenPath,
	isPortableTengenPath,
	rewriteLegacyHomePathToPortable,
	toPortableTengenPath,
} from "@tengen/action-rpc";

export interface PortableDataMigrationSummary {
	readonly rewrittenFiles: number;
	readonly renamedShards: number;
	verifySessions(): void;
	readonly pythonVenvWarnings: string[];
	readonly mcpConfigWarnings: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readJsonSafe(filePath: string): unknown {
	if (!existsSync(filePath)) return undefined;
	try {
		return JSON.parse(readFileSync(filePath, "utf8")) as unknown;
	} catch {
		return undefined;
	}
}

function writeJsonIfChanged(filePath: string, nextValue: unknown, indent: string | number = 2): boolean {
	const serialized = `${JSON.stringify(nextValue, null, indent)}\n`;
	try {
		const previous = readFileSync(filePath, "utf8");
		if (previous === serialized) return false;
	} catch {
		// 文件不存在或不可读时继续写
	}
	writeFileSync(filePath, serialized, "utf8");
	return true;
}

function rewriteString(value: unknown, oldHome: string): string | undefined {
	if (typeof value !== "string" || value.length === 0) return undefined;
	return rewriteLegacyHomePathToPortable(value, oldHome);
}

function rewriteRecordKeys(record: unknown, oldHome: string): Record<string, unknown> | undefined {
	if (!isRecord(record)) return undefined;
	const next: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(record)) {
		next[rewriteLegacyHomePathToPortable(key, oldHome)] = value;
	}
	return next;
}

function encodeShardName(value: string): string {
	return `--${value.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

function rewriteDesktopConfig(targetHome: string, oldHome: string): boolean {
	const filePath = join(targetHome, "desktop-config.json");
	const raw = readJsonSafe(filePath);
	if (!isRecord(raw)) return false;

	const next: Record<string, unknown> = { ...raw };
	if (typeof raw.workspacePath === "string") {
		const portableWorkspace = rewriteLegacyHomePathToPortable(raw.workspacePath, oldHome);
		if (portableWorkspace === "$TENGEN_HOME/workspace") {
			delete next.workspacePath;
		} else {
			next.workspacePath = portableWorkspace;
		}
	}

	const rewriteProjects = (entries: unknown): unknown => {
		if (!Array.isArray(entries)) return entries;
		return entries.map((entry) => {
			if (typeof entry === "string") return rewriteLegacyHomePathToPortable(entry, oldHome);
			if (isRecord(entry) && typeof entry.path === "string") {
				return { ...entry, path: rewriteLegacyHomePathToPortable(entry.path, oldHome) };
			}
			return entry;
		});
	};

	if (Array.isArray(raw.projects)) next.projects = rewriteProjects(raw.projects);
	if (Array.isArray(raw.archivedProjects)) next.archivedProjects = rewriteProjects(raw.archivedProjects);
	return writeJsonIfChanged(filePath, next, 2);
}

function rewriteSpaces(targetHome: string, oldHome: string): boolean {
	const filePath = join(targetHome, "spaces.v1.json");
	const raw = readJsonSafe(filePath);
	if (!isRecord(raw) || !isRecord(raw.data)) return false;

	const nextData: Record<string, unknown> = { ...raw.data };
	const projects = rewriteRecordKeys(raw.data.projects, oldHome);
	if (projects) nextData.projects = projects;
	const conversations = rewriteRecordKeys(raw.data.conversations, oldHome);
	if (conversations) nextData.conversations = conversations;
	return writeJsonIfChanged(filePath, { ...raw, data: nextData }, "\t");
}

function rewriteSessionPins(targetHome: string, oldHome: string): boolean {
	const filePath = join(targetHome, "desktop-app", "session-pins.json");
	const raw = readJsonSafe(filePath);
	if (!isRecord(raw) || !Array.isArray(raw.pins)) return false;
	const pins = raw.pins.map((entry) => {
		if (!isRecord(entry) || typeof entry.path !== "string") return entry;
		return { ...entry, path: rewriteLegacyHomePathToPortable(entry.path, oldHome) };
	});
	return writeJsonIfChanged(filePath, { ...raw, pins }, 2);
}

function rewriteConversationTags(targetHome: string, oldHome: string): boolean {
	const filePath = join(targetHome, "desktop-app", "conversation-tags.json");
	const raw = readJsonSafe(filePath);
	if (!isRecord(raw) || !isRecord(raw.assignments)) return false;
	const assignments = rewriteRecordKeys(raw.assignments, oldHome);
	return assignments ? writeJsonIfChanged(filePath, { ...raw, assignments }, 2) : false;
}

function rewriteOwnershipCatalog(targetHome: string, oldHome: string): boolean {
	const filePath = join(targetHome, "conversation-ownership.v1.json");
	const raw = readJsonSafe(filePath);
	if (!isRecord(raw) || !Array.isArray(raw.records)) return false;
	const records = raw.records.map((entry) => {
		if (!isRecord(entry)) return entry;
		const next = { ...entry };
		if (typeof entry.sessionPath === "string") {
			next.sessionPath = rewriteLegacyHomePathToPortable(entry.sessionPath, oldHome);
		}
		if (typeof entry.cwd === "string") {
			next.cwd = rewriteLegacyHomePathToPortable(entry.cwd, oldHome);
		}
		return next;
	});
	return writeJsonIfChanged(filePath, { ...raw, records }, 2);
}

function rewriteImState(targetHome: string, oldHome: string): boolean {
	const filePath = join(targetHome, "desktop-app", "im-state.json");
	const raw = readJsonSafe(filePath);
	if (!isRecord(raw) || !Array.isArray(raw.sessions)) return false;
	const sessions = raw.sessions.map((entry) => {
		if (!isRecord(entry) || typeof entry.sessionPath !== "string") return entry;
		return { ...entry, sessionPath: rewriteLegacyHomePathToPortable(entry.sessionPath, oldHome) };
	});
	return writeJsonIfChanged(filePath, { ...raw, sessions }, 2);
}

function rewriteAutomations(targetHome: string, oldHome: string): number {
	let count = 0;
	const tasksFile = join(targetHome, "automations.json");
	const raw = readJsonSafe(tasksFile);
	if (isRecord(raw) && Array.isArray(raw.tasks)) {
		const tasks = raw.tasks.map((task) => {
			if (!isRecord(task) || !isRecord(task.runTarget)) return task;
			const rt = { ...task.runTarget };
			if (typeof rt.projectCwd === "string") {
				rt.projectCwd = rewriteLegacyHomePathToPortable(rt.projectCwd, oldHome);
			}
			if (typeof rt.sessionPath === "string") {
				rt.sessionPath = rewriteLegacyHomePathToPortable(rt.sessionPath, oldHome);
			}
			return { ...task, runTarget: rt };
		});
		if (writeJsonIfChanged(tasksFile, { ...raw, tasks }, 2)) count += 1;
	}

	const recordsRoot = join(targetHome, "task-records");
	if (existsSync(recordsRoot)) {
		for (const taskEntry of readdirSync(recordsRoot, { withFileTypes: true })) {
			if (!taskEntry.isDirectory()) continue;
			const taskDir = join(recordsRoot, taskEntry.name);
			for (const file of readdirSync(taskDir, { withFileTypes: true })) {
				if (!file.isFile() || !file.name.endsWith(".jsonl")) continue;
				const recordPath = join(taskDir, file.name);
				if (rewriteJsonlPaths(recordPath, ["sessionPath"], oldHome)) {
					count += 1;
				}
			}
		}
	}
	return count;
}

function rewriteBatchProjects(targetHome: string, oldHome: string): number {
	let count = 0;
	const workspaceRoot = join(targetHome, "workspace");
	if (!existsSync(workspaceRoot)) return 0;
	for (const entry of readdirSync(workspaceRoot, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const tengenDir = join(workspaceRoot, entry.name, ".tengen");
		const metaFile = join(tengenDir, "meta.json");
		const meta = readJsonSafe(metaFile);
		if (isRecord(meta) && Array.isArray(meta.items)) {
			const items = meta.items.map((item) => {
				if (!isRecord(item) || typeof item.sourcePath !== "string") return item;
				return { ...item, sourcePath: rewriteLegacyHomePathToPortable(item.sourcePath, oldHome) };
			});
			if (writeJsonIfChanged(metaFile, { ...meta, items }, 2)) count += 1;
		}
		const statesFile = join(tengenDir, "task-states.json");
		const states = readJsonSafe(statesFile);
		if (isRecord(states)) {
			const nextStates: Record<string, unknown> = {};
			for (const [taskId, state] of Object.entries(states)) {
				if (isRecord(state) && typeof state.sessionPath === "string") {
					nextStates[taskId] = {
						...state,
						sessionPath: rewriteLegacyHomePathToPortable(state.sessionPath, oldHome),
					};
				} else {
					nextStates[taskId] = state;
				}
			}
			if (writeJsonIfChanged(statesFile, nextStates, 2)) count += 1;
		}
	}
	return count;
}

// 续接种子可能含大块消息与插件私有数据。只替换顶层路径值，保留其他字段和换行的原字节。
function replaceSeedPath(line: string, path: string): string {
	let depth = 0;
	for (const token of line.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]]/g)) {
		const value = token[0];
		if (value === "{" || value === "[") depth++;
		else if (value === "}" || value === "]") depth--;
		else if (depth === 1 && JSON.parse(value) === "sourceSessionPath") {
			const after = token.index + value.length;
			const match = /^(\s*:\s*)"(?:[^"\\]|\\.)*"/.exec(line.slice(after));
			if (match) return line.slice(0, after) + match[1] + JSON.stringify(path) + line.slice(after + match[0].length);
		}
	}
	throw new Error("Missing continuation source path");
}

// 父路径或切点已冲突的文件不能只改头，否则可能把冲突悄悄变成有效的父链。
function portableContinuation(
	rest: string,
	header: Record<string, unknown>,
	oldHome: string,
	originalParent: unknown,
): string | undefined {
	if (
		header.recordType !== "conversation.header" ||
		header.schemaVersion !== 2 ||
		typeof header.parentSessionPath !== "string" ||
		typeof header.parentEntryId !== "string"
	)
		return rest;
	const end = rest.indexOf("\n", 1);
	if (end < 0) return rest;
	const line = rest.slice(1, end);
	const seed: unknown = JSON.parse(line);
	if (!isRecord(seed) || seed.recordType !== "conversation.continuation.seed") return rest;
	if (
		seed.schemaVersion !== 2 ||
		seed.sourceEntryId !== header.parentEntryId ||
		typeof originalParent !== "string" ||
		(originalParent !== seed.sourceSessionPath &&
			fromPortableTengenPath(originalParent, oldHome) !== seed.sourceSessionPath)
	)
		return undefined;
	if (seed.sourceSessionPath === header.parentSessionPath) return rest;
	return `\n${replaceSeedPath(line, header.parentSessionPath)}${rest.slice(end)}`;
}

type MovedShard = { from: string; to: string };

function rewriteJsonlPaths(filePath: string, fields: readonly string[], oldHome: string, moved?: MovedShard): boolean {
	try {
		const raw = readFileSync(filePath, "utf8");
		const newlineIdx = raw.indexOf("\n");
		const firstLine = newlineIdx === -1 ? raw : raw.slice(0, newlineIdx);
		if (!firstLine.trim()) return false;
		const parsed = JSON.parse(firstLine) as unknown;
		if (!isRecord(parsed)) return false;

		let changed = false;
		const next = { ...parsed };
		for (const field of fields) {
			let updated = rewriteString(parsed[field], oldHome);
			if (field === "parentSessionPath" && moved && updated?.startsWith(moved.from)) {
				updated = moved.to + updated.slice(moved.from.length);
			}
			if (updated !== undefined && updated !== parsed[field]) {
				next[field] = updated;
				changed = true;
			}
		}
		const rest = newlineIdx === -1 ? "" : raw.slice(newlineIdx);
		const body = fields.includes("parentSessionPath")
			? portableContinuation(rest, next, oldHome, parsed.parentSessionPath)
			: rest;
		if (body === undefined || (!changed && body === rest)) return false;
		writeFileSync(filePath, `${changed ? JSON.stringify(next) : firstLine}${body}`, "utf8");
		return true;
	} catch (error) {
		// 非法 JSON 交由原格式读取器报告；写入失败必须中止迁移，不能发布不完整的副本。
		if (error instanceof SyntaxError || !fields.includes("parentSessionPath")) return false;
		throw error;
	}
}

// 暂存根的上级可以是系统别名；根内的目录联接不能把改写引回原数据。
function checkSessionDirectory(targetHome: string, dirPath: string) {
	const expected = join(realpathSync.native(targetHome), relative(targetHome, dirPath));
	if (realpathSync.native(dirPath) !== expected) throw new Error("Invalid staged session directory");
}

function checkSessionFiles(
	targetHome: string,
	directories: ReadonlySet<string>,
	visit?: (dir: string, path: string) => void,
) {
	for (const dir of directories) {
		checkSessionDirectory(targetHome, dir);
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (!/\.jsonl$/i.test(entry.name)) continue;
			const path = join(dir, entry.name);
			const stat = lstatSync(path);
			if (!stat.isFile() || stat.nlink !== 1) throw new Error("Invalid staged JSONL file");
			visit?.(dir, path);
		}
	}
}

function renameLegacySessionShards(targetHome: string, oldHome: string, directories: Set<string>) {
	const moved = new Map<string, MovedShard>();
	const sessionsRoot = join(targetHome, "agent", "sessions");
	if (!existsSync(sessionsRoot)) return moved;
	checkSessionDirectory(targetHome, sessionsRoot);

	const oldHomePrefix = encodeShardName(resolve(oldHome)).slice(0, -2); // "--C--Users-...-.tengen"
	const oldHomePrefixLower = oldHomePrefix.toLowerCase();
	const portablePrefix = "--$TENGEN_HOME";

	for (const entry of readdirSync(sessionsRoot, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		let shardDir = join(sessionsRoot, entry.name);
		const nameCompare = process.platform === "win32" ? entry.name.toLowerCase() : entry.name;
		const prefixCompare = process.platform === "win32" ? oldHomePrefixLower : oldHomePrefix;
		if (nameCompare === `${prefixCompare}--` || nameCompare.startsWith(`${prefixCompare}-`)) {
			const suffix = entry.name.slice(oldHomePrefix.length);
			const nextName = `${portablePrefix}${suffix}`;
			const nextDir = join(sessionsRoot, nextName);
			if (nextName !== entry.name && !existsSync(nextDir)) {
				renameSync(shardDir, nextDir);
				moved.set(nextDir, {
					from: `${toPortableTengenPath(shardDir, targetHome)}/`,
					to: `${toPortableTengenPath(nextDir, targetHome)}/`,
				});
				shardDir = nextDir;
			}
		}
		directories.add(shardDir);
	}
	return moved;
}

function detectPythonVenvs(targetHome: string): string[] {
	const found: string[] = [];
	const roots = ["workspace", "conversation"];
	const walk = (absDir: string, relDir: string, depth: number): void => {
		if (depth > 4 || !existsSync(absDir)) return;
		if (existsSync(join(absDir, "pyvenv.cfg"))) {
			found.push(relDir);
			return;
		}
		for (const entry of readdirSync(absDir, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			if (entry.name === "node_modules" || entry.name === ".git" || entry.name === ".tengen") continue;
			walk(join(absDir, entry.name), `${relDir}/${entry.name}`, depth + 1);
		}
	};
	for (const root of roots) {
		walk(join(targetHome, root), root, 0);
	}
	return found;
}

function detectMcpOldHomeReferences(targetHome: string, oldHome: string): string[] {
	const mcpPath = join(targetHome, "agent", "mcp.json");
	const raw = readJsonSafe(mcpPath);
	if (!isRecord(raw) || !isRecord(raw.mcpServers)) return [];
	const needle = (process.platform === "win32" ? resolve(oldHome).toLowerCase() : resolve(oldHome)).replaceAll(
		"\\",
		"/",
	);
	const warned: string[] = [];
	for (const [serverName, config] of Object.entries(raw.mcpServers)) {
		const serialized = JSON.stringify(config).replaceAll("\\\\", "/");
		const hay = process.platform === "win32" ? serialized.toLowerCase() : serialized;
		if (hay.includes(needle)) {
			warned.push(serverName);
		}
	}
	return warned;
}

/**
 * 幂等地将目标数据目录内所有受管存储中的旧 `oldHome` 绝对路径升级为 `$TENGEN_HOME/...`，
 * 同时扫描无法自动改写的 Python venv 与用户手写 mcp.json 引用以供迁移报告提醒。
 */
export function migratePortableDataInHome(targetHome: string, oldHome: string): PortableDataMigrationSummary {
	let rewrittenFiles = 0;

	if (rewriteDesktopConfig(targetHome, oldHome)) rewrittenFiles += 1;
	if (rewriteSpaces(targetHome, oldHome)) rewrittenFiles += 1;
	if (rewriteSessionPins(targetHome, oldHome)) rewrittenFiles += 1;
	if (rewriteConversationTags(targetHome, oldHome)) rewrittenFiles += 1;
	if (rewriteOwnershipCatalog(targetHome, oldHome)) rewrittenFiles += 1;
	if (rewriteImState(targetHome, oldHome)) rewrittenFiles += 1;
	rewrittenFiles += rewriteAutomations(targetHome, oldHome);
	rewrittenFiles += rewriteBatchProjects(targetHome, oldHome);

	const directories = new Set(
		[
			join(targetHome, "conversation", ".tengen", "sessions"),
			join(targetHome, "im-gateway", "conversation", ".tengen", "sessions"),
			join(targetHome, "knowledges", "processing_records", ".tengen", "sessions"),
		].filter((dir) => existsSync(dir)),
	);
	// 与桌面目录发现一致，兼容已登记和归档项目的存量目录。只遍历已经复制到暂存根的项目。
	const config = readJsonSafe(join(targetHome, "desktop-config.json"));
	if (isRecord(config)) {
		for (const entries of [config.projects, config.archivedProjects]) {
			if (!Array.isArray(entries)) continue;
			for (const entry of entries) {
				const path = isRecord(entry) ? entry.path : entry;
				if (typeof path !== "string" || !isPortableTengenPath(path)) continue;
				const project = fromPortableTengenPath(path, targetHome);
				if (isPortableTengenPath(project)) continue;
				const dir = join(project, ".tengen", "sessions");
				if (existsSync(dir)) directories.add(dir);
			}
		}
	}
	const moved = renameLegacySessionShards(targetHome, oldHome, directories);
	checkSessionFiles(targetHome, directories, (dir, path) => {
		if (rewriteJsonlPaths(path, ["cwd", "parentSessionPath"], oldHome, moved.get(dir))) rewrittenFiles++;
	});

	// plugins-manifest.json 清理冗余 rootPath
	const pluginsManifestPath = join(targetHome, "plugins-manifest.json");
	const pluginsManifest = readJsonSafe(pluginsManifestPath);
	if (isRecord(pluginsManifest)) {
		let changed = false;
		const sanitized: Record<string, unknown> = {};
		for (const [id, plugin] of Object.entries(pluginsManifest)) {
			if (isRecord(plugin) && "rootPath" in plugin) {
				const { rootPath: _ignored, ...rest } = plugin;
				sanitized[id] = rest;
				changed = true;
			} else {
				sanitized[id] = plugin;
			}
		}
		if (changed && writeJsonIfChanged(pluginsManifestPath, sanitized, 2)) {
			rewrittenFiles += 1;
		}
	}

	return {
		rewrittenFiles,
		renamedShards: moved.size,
		verifySessions() {
			// 发布前再检查一次，包括无需重写的原生文件。
			checkSessionFiles(targetHome, directories);
		},
		pythonVenvWarnings: detectPythonVenvs(targetHome),
		mcpConfigWarnings: detectMcpOldHomeReferences(targetHome, oldHome),
	};
}
