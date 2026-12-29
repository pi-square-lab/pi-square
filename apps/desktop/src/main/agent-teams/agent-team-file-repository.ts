import type { Dirent } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { getPiSquareHomePath } from "@pi-square/action-rpc";
import type {
	AgentProfile,
	AgentTeamDocument,
	AgentTeamExtensionRegistry,
	TeamDefinition,
	TeamMember,
} from "@pi-square/agent-team";
import { DEFAULT_AGENT_TEAM_EXTENSIONS, parseAgentTeamDocument, parsePluginBlueprintId } from "@pi-square/agent-team";
import { atomicWriteFileAsync, atomicWriteJSONAsync } from "@pi-square/toolkit/atomic-write";
import { getAppLogger } from "../logger.js";
import { agentBlueprintRegistry } from "./agent-blueprint-registry.js";
import {
	type AgentTeamStorageIndex,
	agentDefinitionPath,
	agentTeamAgentsRoot,
	agentTeamDefinitionsRoot,
	assertTeamResourceId,
	checkTeamDirectory,
	createAgentTeamStorageKey,
	memberAssignmentFileName,
	openAgentTeamStorage,
	readTeamStorageFile,
	readTeamStorageJson,
	teamDefinitionPath,
} from "./agent-team-storage-layout.js";
import { reconcilePluginAgentPresets } from "./plugin-agent-preset-reconcile.js";

const log = getAppLogger("agent-teams");

const TEAMS_DIR = join(getPiSquareHomePath(), "agent-teams");
const INDEX_FILE = "index.json";
/** 团队目录下存放成员任务书长文本的位置，一名成员一个 Markdown 文件。 */
const MEMBERS_DIR = "members";

export interface AgentTeamFileRepository {
	read(): Promise<AgentTeamDocument>;
	write(document: AgentTeamDocument): Promise<void>;
}

export interface AgentTeamFileRepositoryOptions {
	readonly root?: string;
	readonly extensions?: AgentTeamExtensionRegistry;
}

/** A directory-backed repository. JSON stores indexes; long descriptions live in Markdown files. */
export function createAgentTeamFileRepository(options: AgentTeamFileRepositoryOptions = {}): AgentTeamFileRepository {
	return new DirectoryAgentTeamRepository(
		options.root ?? TEAMS_DIR,
		options.extensions ?? DEFAULT_AGENT_TEAM_EXTENSIONS,
	);
}

class DirectoryAgentTeamRepository implements AgentTeamFileRepository {
	/**
	 * 上一次读取中读坏的 Agent 目录。写回时必须保留它们：
	 * 读不出来只说明这一份数据坏了，不代表用户删除了这个 Agent。
	 */
	private unreadableAgentIds: ReadonlySet<string> = new Set();

	constructor(
		private readonly root: string,
		private readonly extensions: AgentTeamExtensionRegistry,
	) {}

	async read(): Promise<AgentTeamDocument> {
		const index = await openAgentTeamStorage(this.root);
		const agents = await this.readAgents(index);
		const teams: TeamDefinition[] = [];
		for (const [teamId, directory] of Object.entries(index.teams).sort((left, right) =>
			left[1].localeCompare(right[1]),
		)) {
			const root = teamDefinitionPath(this.root, directory);
			await checkTeamDirectory(join(root, MEMBERS_DIR));
			const manifest = await readTeamStorageJson(join(root, "team.json"));
			if (manifest.id !== teamId) throw new Error(`Agent Team directory index mismatch: ${teamId}`);
			const team = await parseTeamManifest(manifest, root);
			teams.push(team);
		}
		const document = parseAgentTeamDocument(
			{
				schemaVersion: index.schemaVersion,
				revision: index.revision,
				agents,
				teams,
			},
			this.extensions,
		);
		assertCurrentIdentities(document);
		try {
			return await this.installPresets(document);
		} catch (error) {
			// 已存的配置刚刚完整通过了校验，预设对齐失败只说明这一轮重铺不成立。为它让整份配置
			// 读废，用户失去的就是全部智能体、团队和团队对话；退回已存的那一份，下次启动再对齐。
			log.error("agent preset reconcile failed; using stored configuration", {
				error: error instanceof Error ? error.message : String(error),
			});
			return document;
		}
	}

	/** 预设与用户自建的资源走同一套文档校验和写入流程。 */
	private async installPresets(document: AgentTeamDocument): Promise<AgentTeamDocument> {
		const reconciled = reconcilePluginAgentPresets({
			document,
			agents: agentBlueprintRegistry.listPluginAgents(),
			teams: agentBlueprintRegistry.listPluginTeams(),
			declarations: agentBlueprintRegistry.listPluginPresetDeclarations(),
		});
		if (!reconciled) return document;
		const parsed = parseAgentTeamDocument(reconciled.document, this.extensions);
		await this.write(parsed);
		log.info("agent presets installed", {
			agents: reconciled.installedAgentIds.length,
			teams: reconciled.installedTeamIds.length,
			removedAgents: reconciled.removedAgentIds.length,
			removedTeams: reconciled.removedTeamIds.length,
		});
		return parsed;
	}

	async write(document: AgentTeamDocument): Promise<void> {
		assertCurrentIdentities(document);
		const currentIndex = await openAgentTeamStorage(this.root);
		const agentDirectories = await planDirectories(
			agentTeamAgentsRoot(this.root),
			currentIndex.agents,
			document.agents,
		);
		const teamDirectories = await planDirectories(
			agentTeamDefinitionsRoot(this.root),
			currentIndex.teams,
			document.teams,
		);
		for (const directory of Object.values(teamDirectories)) {
			await checkTeamDirectory(join(teamDefinitionPath(this.root, directory), MEMBERS_DIR));
		}
		for (const agent of document.agents) {
			const directory = agentDirectories[agent.id]!;
			const agentRoot = agentDefinitionPath(this.root, directory);
			await atomicWriteJSONAsync(join(agentRoot, "agent.json"), serializeAgent(agent));
			await atomicWriteFileAsync(join(agentRoot, "description.md"), agent.description);
			// 只落用户的显式覆盖：把 blueprint 默认提示词写进文件等于把默认值钉死成覆盖，
			// 之后升级 blueprint 再也到不了存量用户手里。
			if (agent.systemPrompt !== undefined)
				await atomicWriteFileAsync(join(agentRoot, "system-prompt.md"), agent.systemPrompt);
			else await rm(join(agentRoot, "system-prompt.md"), { force: true });
		}
		for (const agentId of this.unreadableAgentIds) {
			const directory = currentIndex.agents[agentId];
			if (directory) agentDirectories[agentId] = directory;
		}
		await removeDeletedMappedDirectories(agentTeamAgentsRoot(this.root), currentIndex.agents, agentDirectories);

		for (const team of document.teams) {
			const directory = teamDirectories[team.id]!;
			const teamRoot = teamDefinitionPath(this.root, directory);
			await atomicWriteJSONAsync(join(teamRoot, "team.json"), serializeTeam(team));
			await atomicWriteFileAsync(join(teamRoot, "description.md"), team.description);
			await writeMemberAssignments(teamRoot, team.members);
		}
		await removeDeletedMappedDirectories(agentTeamDefinitionsRoot(this.root), currentIndex.teams, teamDirectories);
		const nextIndex: AgentTeamStorageIndex = {
			...currentIndex,
			revision: document.revision,
			teams: teamDirectories,
			agents: agentDirectories,
		};
		await atomicWriteJSONAsync(join(this.root, INDEX_FILE), nextIndex);
	}

	/**
	 * 逐个目录读取，损坏的目录跳过并记入 {@link unreadableAgentIds}。
	 *
	 * 这里刻意不做批量 try/catch：任何一个目录缺 `agent.json` / `description.md` 都会让整批读取
	 * 抛 ENOENT，若把它当成「一个 Agent 都没有」，随后的 write() 会按空集合清理，
	 * 把其余完好的 Agent 目录一并删掉——一次读失败会升级成永久数据丢失。
	 */
	private async readAgents(index: AgentTeamStorageIndex): Promise<AgentProfile[]> {
		const unreadable = new Set<string>();
		const agents = await Promise.all(
			Object.entries(index.agents)
				.sort((left, right) => left[1].localeCompare(right[1]))
				.map(async ([agentId, directory]) => {
					try {
						const agent = await readAgentDirectory(agentDefinitionPath(this.root, directory));
						if (agent.id !== agentId) throw new Error(`Agent directory index mismatch: ${agentId}`);
						return agent;
					} catch (error) {
						unreadable.add(agentId);
						log.error("failed to read agent profile directory", {
							directory,
							error: error instanceof Error ? error.message : String(error),
						});
						return undefined;
					}
				}),
		);
		this.unreadableAgentIds = unreadable;
		return agents.filter((agent): agent is AgentProfile => agent !== undefined);
	}
}

async function readAgentDirectory(root: string): Promise<AgentProfile> {
	await checkTeamDirectory(root);
	const value = await readTeamStorageJson(join(root, "agent.json"));
	const description = await readTeamStorageFile(join(root, "description.md"));
	const systemPrompt = await readOptionalFile(join(root, "system-prompt.md"));
	return {
		...value,
		description,
		...(systemPrompt?.trim() ? { systemPrompt } : {}),
	} as AgentProfile;
}

function assertCurrentIdentities(document: AgentTeamDocument): void {
	for (const agent of document.agents) {
		assertTeamResourceId(agent.id);
		if (!parsePluginBlueprintId(agent.blueprintId)) throw new Error("Invalid Agent Team storage blueprint");
	}
	for (const team of document.teams) {
		assertTeamResourceId(team.id);
		for (const member of team.members) assertTeamResourceId(member.id);
	}
}

/** 写入和删除只限索引拥有的目录。新资源不能覆盖磁盘上的同名孤立目录。 */
async function planDirectories(
	root: string,
	current: Readonly<Record<string, string>>,
	resources: readonly { id: string; name: string }[],
): Promise<Record<string, string>> {
	const next: Record<string, string> = {};
	for (const directory of Object.values(current)) await checkTeamDirectory(join(root, directory));
	for (const { id, name } of resources) {
		const directory = current[id] ?? createAgentTeamStorageKey(name, id);
		if (!current[id] && (await checkTeamDirectory(join(root, directory)))) {
			throw new Error("Unowned Agent Team storage directory");
		}
		next[id] = directory;
	}
	return next;
}

function serializeAgent(agent: AgentProfile): Omit<AgentProfile, "description" | "systemPrompt"> {
	const { description: _description, systemPrompt: _systemPrompt, ...metadata } = agent;
	return metadata;
}

function serializeTeam(team: TeamDefinition): Omit<TeamDefinition, "description"> {
	const { description: _description, ...metadata } = team;
	return { ...metadata, members: team.members.map(serializeMember) };
}

/** 任务书的补充指令是长文本，按 ADR-0106 的合同落到独立 Markdown，不进 team.json。 */
function serializeMember(member: TeamMember): TeamMember {
	if (!member.assignment) return member;
	const { instructions: _instructions, ...assignment } = member.assignment;
	return { ...member, assignment: Object.keys(assignment).length > 0 ? assignment : undefined };
}

async function writeMemberAssignments(teamRoot: string, members: readonly TeamMember[]): Promise<void> {
	const membersRoot = join(teamRoot, MEMBERS_DIR);
	const expected = new Set<string>();
	for (const member of members) {
		const instructions = member.assignment?.instructions;
		if (!instructions) continue;
		const file = memberAssignmentFileName(member.id, member.handle);
		expected.add(file);
		await atomicWriteFileAsync(join(membersRoot, file), instructions);
	}
	await removeStaleAssignmentFiles(membersRoot, expected);
}

/** 成员被移出团队或清空任务书后，孤儿文件必须一并消失，否则重新入团会读到上一任的交待。 */
async function removeStaleAssignmentFiles(membersRoot: string, expected: ReadonlySet<string>): Promise<void> {
	let entries: Dirent[];
	try {
		entries = await readdir(membersRoot, { withFileTypes: true });
	} catch (error) {
		if (isMissingFile(error)) return;
		throw error;
	}
	await Promise.all(
		entries
			.filter(
				(entry) =>
					entry.isFile() &&
					/^[\p{L}\p{M}\p{N}-]{1,48}--[a-f0-9]{10}\.md$/u.test(entry.name) &&
					!expected.has(entry.name),
			)
			.map((entry) => rm(join(membersRoot, entry.name), { force: true })),
	);
}

async function parseTeamManifest(value: unknown, root: string): Promise<TeamDefinition> {
	if (!isRecord(value)) throw new Error(`Invalid Agent Team manifest: ${root}`);
	const description = await readTeamStorageFile(join(root, "description.md"));
	const members = Array.isArray(value.members)
		? await Promise.all(value.members.map((member: unknown) => readMemberAssignment(member, root)))
		: value.members;
	return { ...value, description, members } as TeamDefinition;
}

async function readMemberAssignment(value: unknown, teamRoot: string): Promise<unknown> {
	if (!isRecord(value) || typeof value.id !== "string") return value;
	if (typeof value.handle !== "string") return value;
	assertTeamResourceId(value.id);
	const instructions = await readOptionalFile(
		join(teamRoot, MEMBERS_DIR, memberAssignmentFileName(value.id, value.handle)),
	);
	if (instructions === undefined || instructions.trim().length === 0) return value;
	const assignment = isRecord(value.assignment) ? value.assignment : {};
	return { ...value, assignment: { ...assignment, instructions } };
}

async function readOptionalFile(path: string): Promise<string | undefined> {
	try {
		return await readTeamStorageFile(path);
	} catch (error) {
		if (isMissingFile(error)) return undefined;
		throw error;
	}
}

async function removeDeletedMappedDirectories(
	root: string,
	current: Readonly<Record<string, string>>,
	next: Readonly<Record<string, string>>,
): Promise<void> {
	await Promise.all(
		Object.entries(current)
			.filter(([id]) => next[id] === undefined)
			.map(([, directory]) => rm(join(root, directory), { recursive: true, force: true })),
	);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissingFile(error: unknown): boolean {
	return isRecord(error) && error.code === "ENOENT";
}
