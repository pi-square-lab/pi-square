import { isAbsolute, join, resolve } from "node:path";
import type { TeamSessionDocument } from "@pi-square/agent-team";
import { type ConversationDocument, RuntimeHost } from "@pi-square/runtime-core";
import { createDurableProcesses, operationDigest } from "@pi-square/runtime-node/durable";
import { managedDirectoryReader } from "../agent-runtime/managed-directory-reader.js";
import { managedTeamMembers, type TeamModelAuthority } from "./managed-team-members.js";
import { TeamOperationQueue } from "./team-operation-queue.js";

export function teamCoordinationPath(root: string, id: string) {
	return join(root, "coordination", `${operationDigest(id)}.pi`, "session.sqlite");
}

/** 仅由受信组合根装配。一个隔离宿主对应一个已选 Team，不从历史或窗口参数授予新身份。 */
export function createManagedTeamLedger(options: {
	entries: string;
	root: string;
	cwd: string;
	teamId: string;
	workspaceId: string;
	sessionId: string;
	subject: string;
	signal: AbortSignal;
	members: TeamModelAuthority;
	verify?: () => void;
	resumeOnly?: boolean;
}) {
	const { entries, root, cwd, teamId, workspaceId, sessionId, resumeOnly } = options;
	const lifetime = new AbortController();
	const signal = AbortSignal.any([options.signal, lifetime.signal]);
	signal.throwIfAborted();
	if (
		![root, cwd, entries].every((path) => isAbsolute(path) && resolve(path) === path) ||
		![teamId, workspaceId, options.subject].every((value) => value.trim()) ||
		!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(sessionId)
	)
		throw new Error("Invalid Team ledger scope");
	const directory = join(root, "coordination");
	const memberDirectory = join(root, "members", sessionId);
	const subject = operationDigest(["team-ledger-v1", options.subject, teamId, workspaceId, cwd]);
	const binding = { cwd, agentId: "team-coordination", revision: operationDigest([subject, sessionId]) };
	const scope = { ...binding, family: sessionId, subject };
	const coordinationPath = teamCoordinationPath(root, sessionId);
	const reader = managedDirectoryReader(entries, signal);
	const entry = join(entries, "ledger.mjs");
	const group = createDurableProcesses({
		ledger: true,
		scope,
		host: { entry },
		worker: { entry },
		hostInput: async () => Buffer.from(JSON.stringify(scope)),
		workerInput: async () => Buffer.from(JSON.stringify({ scope, directory })),
		leaseSignal: () => signal,
	});
	let starting: Promise<void> | undefined;
	const lane = new TeamOperationQueue();
	function check(id: string) {
		signal.throwIfAborted();
		if (id !== sessionId) throw new Error("Unbound Team ledger");
		options.verify?.();
		signal.throwIfAborted();
	}
	const members = managedTeamMembers({
		entries,
		cwd,
		directory: memberDirectory,
		subject: binding.revision,
		signal,
		members: options.members,
		check: () => check(sessionId),
	});
	function checkPath(path: string) {
		if (path !== coordinationPath) throw new Error("Unbound Team ledger path");
	}
	class LedgerRuntime extends RuntimeHost {
		override close() {
			lifetime.abort();
			return super.close();
		}
	}
	const runtime = new LedgerRuntime({
		createSessionBackend: () => ({
			async createAssembly(request) {
				check(sessionId);
				if (request.cwd !== cwd || request.executionMode !== "sandbox") throw new Error("Team scope changed");
				if (request.agent?.id !== binding.agentId) {
					if (!runtime.getSessionPath(sessionId)) throw new Error("Missing Team ledger writer");
					return members.createAssembly(request);
				}
				if (request.sessionId !== sessionId || (resumeOnly && !request.sessionPath))
					throw new Error("Unbound Team ledger");
				if (request.sessionPath !== undefined) checkPath(request.sessionPath);
				starting ??= group.start();
				await starting;
				await reader.drain();
				check(sessionId);
				const ledger = await group.backend.createAssembly(request);
				const messages = ledger.conversationController;
				const metadata = ledger.metadataController;
				if (!messages || !metadata) {
					await ledger.lifecycle.dispose();
					throw new Error("Missing Team ledger ports");
				}
				// Team 的任务、投递与发布可以并行，只将实际写命令串行到上一笔回执核实之后。
				return {
					...ledger,
					conversationController: {
						async appendMessage(record) {
							const copy = structuredClone(record);
							return lane.run(sessionId, () => messages.appendMessage(copy));
						},
					},
					metadataController: {
						...metadata,
						async appendEntry(type, data) {
							const copy: unknown = structuredClone(data);
							return lane.run(sessionId, () => metadata.appendEntry(type, copy));
						},
					},
					lifecycle: { ...ledger.lifecycle, dispose: () => lane.run(sessionId, () => ledger.lifecycle.dispose()) },
				};
			},
			async dispose() {
				await Promise.all([reader.drain(), group.close(), members.dispose?.()]);
			},
		}),
	});
	return {
		runtime,
		signal,
		sessionId,
		cwd,
		teamId,
		workspaceId,
		check,
		members,
		coordinationPath,
		async open(id: string, path?: string) {
			check(id);
			if (path !== undefined) checkPath(path);
			const current = runtime.getSessionPath(id);
			if (current && current !== path) throw new Error("Team ledger already attached");
			if (!current)
				await runtime.createSession({
					agent: { id: binding.agentId },
					sessionId: id,
					cwd,
					executionMode: "sandbox",
					sessionPath: path,
				});
			check(id);
			const sessionPath = runtime.getSessionPath(id);
			if (sessionPath !== coordinationPath) throw new Error("Team ledger path changed");
			return { sessionId: id, sessionPath };
		},
		async preview(id: string, path: string) {
			checkPath(path);
			check(id);
			const current = runtime.getSessionPath(id);
			if (current) {
				if (path !== current) throw new Error("Team ledger path changed");
				return runtime.readSessionDocument(id);
			}
			const document = await reader.read<ConversationDocument>({ kind: "ledger", id, path }, () => ({
				directory,
				binding,
				families: [sessionId],
			}));
			check(id);
			return document;
		},
		validate(session: TeamSessionDocument, path: string) {
			check(session.id);
			checkPath(path);
			if (
				session.teamId !== teamId ||
				session.cwd !== cwd ||
				session.workspaceId !== workspaceId ||
				session.workspaceKind !== "project" ||
				session.executionMode !== "sandbox" ||
				session.events.length ||
				session.coordinationRuntime?.sessionId !== sessionId ||
				session.coordinationRuntime.sessionPath !== path ||
				new Set(Object.values(session.memberRuntime).map((item) => item.sessionId)).size !==
					Object.keys(session.memberRuntime).length ||
				Object.values(session.memberRuntime).some(
					(item) => item.sessionId === sessionId || !members.pathMatches(item.sessionId, item.sessionPath),
				)
			)
				throw new Error("Team ledger state binding changed");
		},
	};
}

export type ManagedTeamLedger = ReturnType<typeof createManagedTeamLedger>;
