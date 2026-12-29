import { randomUUID } from "node:crypto";
import { isAbsolute, join, resolve } from "node:path";
import type { TeamSessionDocument, TeamSessionListItem } from "@pi-square/agent-team";
import { operationDigest } from "@pi-square/runtime-node/durable";
import type { ConversationOwnershipCatalogPort } from "../conversations/conversation-ownership-catalog.js";
import { getAppLogger } from "../logger.js";
import { createManagedTeamLedger, type ManagedTeamLedger, teamCoordinationPath } from "./managed-team-ledger.js";
import type { TeamModelAuthority } from "./managed-team-members.js";
import type { AgentTeamSessionService, TeamRunningChangedListener } from "./team-session-service.js";

export interface ManagedTeamProjectOptions extends TeamModelAuthority {
	readonly entries: string;
	readonly root: string;
	readonly cwd: string;
	readonly subject: string;
	readonly signal: AbortSignal;
	readonly creationPaused?: AbortSignal;
	readonly verify: () => void;
}

type Session = { ledger: ManagedTeamLedger; service: AgentTeamSessionService };
type Project = ManagedTeamProjectOptions & { sessions: Map<string, Session> };
let current: Project | undefined;
const listeners = new Set<TeamRunningChangedListener>();

function check(project = current) {
	if (!project || project !== current) throw new Error("Team project is not registered");
	project.signal.throwIfAborted();
	project.verify();
	project.signal.throwIfAborted();
	return project;
}

export function selectedTeamWorkspace() {
	const { cwd } = check();
	return { kind: "project" as const, id: cwd, cwd };
}

export function registerManagedTeamProject(options: ManagedTeamProjectOptions) {
	if (current) throw new Error("Team project already registered");
	options.signal.throwIfAborted();
	if (
		![options.root, options.entries, options.cwd].every((path) => isAbsolute(path) && resolve(path) === path) ||
		!options.subject.trim() ||
		options.model.api !== "openai-responses" ||
		options.model.reasoning
	)
		throw new Error("Invalid Team project");
	options.verify();
	options.signal.throwIfAborted();
	const lifetime = new AbortController();
	const project: Project = {
		...options,
		model: structuredClone(options.model),
		// Windows 为离线副本和 SQLite 相邻文件预留路径预算，完整主体仍由库内 owner 和修订核验。
		root: join(options.root, operationDigest([options.subject, options.cwd]).slice(0, 32)),
		signal: AbortSignal.any([options.signal, lifetime.signal]),
		sessions: new Map(),
	};
	let cleanup: Promise<void> | undefined;
	function close() {
		if (!cleanup) {
			if (current === project) current = undefined;
			options.signal.removeEventListener("abort", retire);
			const sessions = [...project.sessions.values()];
			project.sessions.clear();
			lifetime.abort();
			cleanup = Promise.allSettled(sessions.map(({ ledger }) => ledger.runtime.close())).then((results) => {
				const errors = results.filter((result) => result.status === "rejected").map((result) => result.reason);
				if (errors.length) throw new AggregateError(errors, "Team project release failed");
			});
		}
		return cleanup;
	}
	function retire() {
		void close().catch(() => getAppLogger("agent-teams").warn("Team project release failed"));
	}
	current = project;
	options.signal.addEventListener("abort", retire, { once: true });
	return { close };
}

/** IPC 在项目选择之前即绑定本门面；不缓存普通宿主，也不根据来路路径选择工作区。 */
export function managedTeamSessions(
	catalog: ConversationOwnershipCatalogPort,
	createService: (ledger: ManagedTeamLedger) => AgentTeamSessionService,
) {
	// IPC 对快照的异步补充可能迟于旧宿主关闭；同一 ID 重开不能接收旧代的文档。
	const documents = new WeakMap<TeamSessionDocument, AgentTeamSessionService>();
	function remember(service: AgentTeamSessionService, session: TeamSessionDocument) {
		if (active(session.id) !== service) throw new Error("Retired Team session");
		documents.set(session, service);
		return session;
	}
	function ownerOf(session: TeamSessionDocument) {
		const service = active(session.id);
		if (documents.get(session) !== service) throw new Error("Retired Team document");
		return service;
	}
	function issue(project: Project, id: string, teamId: string, create: boolean) {
		check(project);
		const known = project.sessions.get(id);
		if (known) {
			if (create || known.ledger.teamId !== teamId) throw new Error("Conflicting Team session binding");
			known.ledger.check(id);
			return known;
		}
		const ledger = createManagedTeamLedger({
			...project,
			members: project,
			sessionId: id,
			teamId,
			workspaceId: project.cwd,
			resumeOnly: !create,
		});
		const service = createService(ledger);
		service.onRunningChanged((path, running, sessionId) => {
			if (!ledger.signal.aborted) for (const listener of listeners) listener(path, running, sessionId);
		});
		const route = { ledger, service };
		project.sessions.set(id, route);
		ledger.signal.addEventListener(
			"abort",
			() => {
				if (project.sessions.get(id) === route) project.sessions.delete(id);
			},
			{ once: true },
		);
		return route;
	}
	function active(id: string) {
		const route = check().sessions.get(id);
		if (!route) throw new Error("Unbound Team session");
		route.ledger.check(id);
		return route.service;
	}
	async function existing(id: string, path?: string) {
		const project = check();
		const route = project.sessions.get(id);
		if (route) {
			if (path !== undefined && route.ledger.coordinationPath !== path) throw new Error("Team ledger path changed");
			return active(id);
		}
		if (!path || path !== teamCoordinationPath(project.root, id)) throw new Error("Team ledger path required");
		const owner = await catalog.getOwner(path);
		if (owner?.role !== "coordination" || owner.teamSessionId !== id) throw new Error("Unowned Team session");
		return issue(project, id, owner.teamId, false).service;
	}
	async function create(
		method: "create" | "createRecord",
		[team, document, workspace, options]: Parameters<AgentTeamSessionService["create"]>,
	) {
		const project = check();
		const id = options?.sessionId ?? randomUUID();
		if (
			project.creationPaused?.aborted ||
			workspace.kind !== "project" ||
			workspace.cwd !== project.cwd ||
			workspace.id !== project.cwd ||
			(options?.executionMode && options.executionMode !== "sandbox")
		)
			throw new Error("Unbound Team workspace");
		const route = issue(project, id, team.id, true);
		try {
			const session = await route.service[method](team, document, workspace, { ...options, sessionId: id });
			return remember(route.service, session);
		} catch (error) {
			await route.ledger.runtime.close();
			throw error;
		}
	}
	return {
		create: (...args: Parameters<AgentTeamSessionService["create"]>) => create("create", args),
		createRecord: (...args: Parameters<AgentTeamSessionService["createRecord"]>) => create("createRecord", args),
		async listSessions(teamId: string): Promise<readonly TeamSessionListItem[]> {
			if (!current) return [];
			const project = check();
			const rows: TeamSessionListItem[] = [];
			for (const row of await catalog.listByTeam(teamId)) {
				if (
					row.owner.role !== "coordination" ||
					row.owner.teamId !== teamId ||
					row.workspaceKind !== "project" ||
					row.workspaceId !== project.cwd ||
					row.cwd !== project.cwd
				)
					continue;
				const id = row.owner.teamSessionId;
				if (row.sessionPath !== teamCoordinationPath(project.root, id)) continue;
				const route = issue(project, id, teamId, false);
				const { session } = await route.service.readSnapshot(id, row.sessionPath);
				rows.push({
					id,
					coordinationSessionPath: row.sessionPath,
					workspaceKind: "project",
					workspaceId: project.cwd,
					cwd: project.cwd,
					title: session.title ?? "",
					createdAt: session.createdAt,
					updatedAt: session.updatedAt,
				});
			}
			check(project);
			return rows.sort((a, b) => b.updatedAt - a.updatedAt);
		},
		async readSnapshot(id: string, path?: string) {
			const service = await existing(id, path);
			const snapshot = await service.readSnapshot(id, path);
			remember(service, snapshot.session);
			return snapshot;
		},
		async renameSession(ref: Parameters<AgentTeamSessionService["renameSession"]>[0], name: string) {
			const service = typeof ref === "string" ? active(ref) : await existing(ref.id, ref.coordinationSessionPath);
			return remember(service, await service.renameSession(ref, name));
		},
		async deleteSession(..._args: Parameters<AgentTeamSessionService["deleteSession"]>): Promise<void> {
			throw new Error("Team ledger deletion is unavailable");
		},
		async updateModelSettings(id: string, settings: Parameters<AgentTeamSessionService["updateModelSettings"]>[1]) {
			const service = active(id);
			return remember(service, await service.updateModelSettings(id, settings));
		},
		async setExecutionMode(id: string, mode: Parameters<AgentTeamSessionService["setExecutionMode"]>[1]) {
			const service = active(id);
			return remember(service, await service.setExecutionMode(id, mode));
		},
		async send(id: string, input: Parameters<AgentTeamSessionService["send"]>[1]) {
			const service = active(id);
			return remember(service, await service.send(id, input));
		},
		async abort(id: string) {
			return active(id).abort(id);
		},
		snapshot: (session: TeamSessionDocument) => ownerOf(session).snapshot(session),
		async displayProjection(session: TeamSessionDocument) {
			const result = await ownerOf(session).displayProjection(session);
			ownerOf(session);
			return result;
		},
		subscribe: (id: string, handler: Parameters<AgentTeamSessionService["subscribe"]>[1]) => {
			const service = active(id);
			const subscription = service.subscribe(id, (event) => {
				if (event.type === "session-snapshot" || event.type === "session-updated")
					remember(service, event.snapshot.session);
				handler(event);
			});
			if (subscription.snapshot) remember(service, subscription.snapshot.snapshot.session);
			return subscription;
		},
		onRunningChanged(listener: TeamRunningChangedListener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		getRunningCoordinationSessionPaths: () =>
			current && !current.signal.aborted
				? [...current.sessions.values()].flatMap(({ service }) => service.getRunningCoordinationSessionPaths())
				: [],
	};
}
