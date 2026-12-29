import { lstat, mkdir, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import type { TeamSessionDocument } from "@tengen/agent-team";
import { type ConversationDocument, RuntimeHost, type RuntimeHostSessionBackend } from "@tengen/runtime-core";
import { resolveConversationFilePath, resolveSessionIdFromPath } from "@tengen/runtime-node/conversation";
import { createDurableProcesses, operationDigest } from "@tengen/runtime-node/durable";
import { managedDirectoryReader } from "../agent-runtime/managed-directory-reader.js";
import { TeamOperationQueue } from "./team-operation-queue.js";
import { readTeamConversationDocument } from "./team-session-file-reader.js";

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
	members: RuntimeHostSessionBackend;
	resumeOnly?: boolean;
}) {
	const { entries, root, cwd, teamId, workspaceId, sessionId, members, resumeOnly } = options;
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
	}
	function memberPath(id: string, path: string) {
		return (
			id !== sessionId &&
			resolveSessionIdFromPath(memberDirectory, path) === id &&
			resolveConversationFilePath(memberDirectory, id) === path
		);
	}
	async function ensureMemberDirectory() {
		// 每层核验后再创建下一层，防止在链接指向的目录里创建成员文件。
		for (const dir of [join(root, "members"), memberDirectory]) {
			check(sessionId);
			await mkdir(dir, { recursive: true, mode: 0o700 });
			if ((await realpath(dir)) !== dir || !(await lstat(dir)).isDirectory())
				throw new Error("Unbound Team member directory");
		}
	}
	async function readMember(path: string) {
		check(sessionId);
		const id = resolveSessionIdFromPath(memberDirectory, path);
		if (!id || !memberPath(id, path) || (await realpath(path)) !== path) throw new Error("Unbound Team member path");
		const info = await lstat(path);
		if (!info.isFile() || info.nlink !== 1) throw new Error("Unbound Team member file");
		const document = await readTeamConversationDocument(id, path);
		check(sessionId);
		if (document.identity.sessionId !== id || document.identity.cwd !== cwd || document.identity.parentSessionPath)
			throw new Error("Unbound Team member history");
		return document;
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
					// 成员只允许本族成员目录中的既有原生文件。账本路径或身份失败不能交给成员执行器。
					const path = request.sessionPath;
					const id = path && resolveSessionIdFromPath(memberDirectory, path);
					if (!runtime.getSessionPath(sessionId) || request.sessionId || (path && (!id || !memberPath(id, path))))
						throw new Error("Unbound Team member");
					if (path) await readMember(path);
					else await ensureMemberDirectory();
					check(sessionId);
					const member = await members.createAssembly({ ...request, sessionDir: memberDirectory });
					const { sessionId: memberId, sessionPath } = member.lifecycle;
					if (
						signal.aborted ||
						!sessionPath ||
						!memberPath(memberId, sessionPath) ||
						member.workspaceView.readWorkingDirectory() !== cwd ||
						(path && path !== sessionPath)
					) {
						await member.lifecycle.dispose();
						throw new Error("Unbound Team member result");
					}
					return member;
				}
				if (request.sessionId !== sessionId || (resumeOnly && !request.sessionPath))
					throw new Error("Unbound Team ledger");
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
		readMember,
		async open(id: string, path?: string) {
			check(id);
			if (path !== undefined && (!path || path.trim() !== path || resolve(path) !== path))
				throw new Error("Invalid Team ledger path");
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
			const sessionPath = runtime.getSessionPath(id);
			if (!sessionPath || (path !== undefined && path !== sessionPath)) throw new Error("Team ledger path changed");
			return { sessionId: id, sessionPath };
		},
		async preview(id: string, path: string) {
			check(id);
			const current = runtime.getSessionPath(id);
			if (current) {
				if (path !== current) throw new Error("Team ledger path changed");
				return runtime.readSessionDocument(id);
			}
			return reader.read<ConversationDocument>({ kind: "ledger", id, path }, () => ({
				directory,
				binding,
				families: [sessionId],
			}));
		},
		validate(session: TeamSessionDocument, path: string) {
			check(session.id);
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
				Object.values(session.memberRuntime).some((item) => !memberPath(item.sessionId, item.sessionPath))
			)
				throw new Error("Team ledger state binding changed");
		},
	};
}

export type ManagedTeamLedger = ReturnType<typeof createManagedTeamLedger>;
