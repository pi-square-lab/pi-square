import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { link, mkdtemp, stat, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { createAgentTeamFixture } from "@pi-square/agent-team";
import { createAssistantMessage } from "@pi-square/ai";
import { beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { entries, provider } from "../agent-runtime/managed-model.fixture.js";
import { ConversationOwnershipCatalog } from "../conversations/conversation-ownership-catalog.js";
import { createManagedTeamLedger } from "./managed-team-ledger.js";
import { managedTeamSessions } from "./managed-team-project.js";
import { registerPresetPluginBlueprints } from "./preset-plugin-blueprints.testing.js";
import { publicAssistantMessage } from "./team-public-message.js";
import { AgentTeamSessionService, registerManagedTeamProject } from "./team-session-service.js";
import { resolveTeamSessionWorkspace } from "./team-workspace.js";

vi.mock("../conversations/resolve-session-config.js", () => ({
	resolveDesktopSessionConfig() {
		throw new Error("Unexpected unscoped Desktop configuration");
	},
}));
vi.mock("../logger.js", () => ({
	getAppLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock("../runtime.js", () => ({ getSharedRuntime: vi.fn() }));
vi.mock("../ipc/fs.js", () => ({ readDesktopConfig: vi.fn(async () => ({})) }));
vi.mock("../sandbox/capability.js", () => ({ assertSandboxAvailableForMode: vi.fn(async () => undefined) }));

beforeAll(async () => {
	registerPresetPluginBlueprints();
	await promisify(execFile)(process.execPath, [
		resolve(import.meta.dirname, "../../../../cli-host/scripts/compile-standalone.mjs"),
		"--entry",
		"ledger",
		"--outfile",
		join(entries, "ledger.mjs"),
	]);
}, 60000);
async function fixture(options: { failMember?: boolean } = {}) {
	const document = createAgentTeamFixture();
	const team = document.teams[0];
	const id = randomUUID();
	const root = await mkdtemp(join(entries, "r-"));
	const workspace = { id: "project:isolated", kind: "project" as const, cwd: root };
	const loop = await provider(new Map(), new Map([[1, "合成回复 1"]]));
	function bind(resumeOnly = false, subject = "local", current = document) {
		const lease = new AbortController();
		const ledger = createManagedTeamLedger({
			entries,
			root,
			cwd: root,
			subject,
			sessionId: id,
			teamId: team.id,
			workspaceId: workspace.id,
			signal: lease.signal,
			resumeOnly,
			members: { model: loop.model, resolveCredential: async () => (options.failMember ? undefined : "isolated") },
		});
		onTestFinished(() => ledger.runtime.close());
		const service = new AgentTeamSessionService({ ledger, readDocument: async () => current });
		return { ledger, service, lease, runtime: ledger.runtime };
	}
	return { id, document, team, workspace, requests: loop.calls, loop, bind };
}
it("受信项目创建记录后跨角色接续、停止签发、冷开重提和撤权均只认原授权", async () => {
	const {
		id,
		team,
		document,
		workspace: { cwd },
		loop,
	} = await fixture();
	const catalog = new ConversationOwnershipCatalog(join(cwd, "catalog.json"));
	const service = managedTeamSessions(
		catalog,
		(ledger) =>
			new AgentTeamSessionService({ ledger, ownershipCatalog: catalog, readDocument: async () => document }),
	);
	const controller = new AbortController();
	const pause = new AbortController();
	const options = {
		model: loop.model,
		entries,
		cwd,
		root: join(cwd, "teams"),
		subject: "fixture",
		signal: controller.signal,
		verify: () => controller.signal.throwIfAborted(),
		resolveCredential: async () => "isolated",
		creationPaused: pause.signal,
	};
	await expect(resolveTeamSessionWorkspace(team.id, id)).rejects.toThrow("not registered");
	const first = registerManagedTeamProject(options);
	onTestFinished(first.close);
	expect(() => registerManagedTeamProject(options)).toThrow("already registered");
	await expect(
		resolveTeamSessionWorkspace(team.id, id, { kind: "project", path: join(cwd, "foreign") }),
	).rejects.toThrow();
	const workspace = await resolveTeamSessionWorkspace(team.id, id);
	const created = await service.createRecord(team, document, workspace, { sessionId: id });
	const path = created.coordinationRuntime!.sessionPath;
	const input = { text: "initial-task", requestId: "once", targetMemberIds: [team.leaderMemberId] };
	await expect(service.send(id, { ...input, modelKey: "local/unapproved" })).rejects.toThrow("Unbound Team model");
	await expect(service.send(id, { ...input, attachments: [{ kind: "file", path: "private.txt" }] })).rejects.toThrow(
		"attachments",
	);
	expect(loop.calls).toHaveLength(0);
	const initial = await service.send(id, input);
	expect(service.snapshot(initial).messages).toHaveLength(2);
	const other = team.members.find((member) => member.id !== team.leaderMemberId)!;
	const followup = { text: "follow-task", requestId: "twice", targetMemberIds: [other.id] };
	await service.send(id, followup);
	expect(loop.calls).toHaveLength(2);
	expect(loop.calls[1]).toContain(other.id);
	expect(loop.calls[1]).toContain("合成回复 1");
	expect(loop.calls[1]).toContain("follow-task");
	expect((await service.listSessions(team.id)).map((item) => item.id)).toEqual([id]);
	const foreign = randomUUID();
	const record = (await catalog.listByTeam(team.id)).find((row) => row.owner.role === "coordination")!;
	await catalog.register([
		{
			...record,
			sessionPath: join(cwd, ".tengen2", "history.jsonl"),
			owner: { ...record.owner, teamSessionId: foreign },
		},
	]);
	expect((await service.listSessions(team.id)).map((item) => item.id)).toEqual([id]);
	expect(() => service.subscribe(foreign, () => {})).toThrow("Unbound");
	await first.close();
	expect(await service.listSessions(team.id)).toEqual([]);
	pause.abort();
	const second = registerManagedTeamProject(options);
	onTestFinished(second.close);
	await expect(service.createRecord(team, document, workspace)).rejects.toThrow();
	await expect(service.readSnapshot(id, join(cwd, ".tengen2", "history.jsonl"))).rejects.toThrow();
	let release!: () => void;
	const pending = new Promise<void>((resolvePending) => {
		release = resolvePending;
	});
	vi.spyOn(catalog, "getOwner").mockImplementationOnce(async () => {
		await pending;
		return record.owner;
	});
	const previous = expect(service.readSnapshot(id, path)).rejects.toThrow("not registered");
	await second.close();
	const third = registerManagedTeamProject(options);
	onTestFinished(third.close);
	const snapshot = await service.readSnapshot(id, path);
	release();
	await previous;
	await expect(service.displayProjection(created)).rejects.toThrow();
	await expect(service.displayProjection(snapshot.session)).resolves.toHaveProperty("memberConversations");
	expect(snapshot.messages).toHaveLength(4);
	await service.send(id, followup);
	expect(loop.calls).toHaveLength(2);
	controller.abort();
	await expect(service.send(id, input)).rejects.toThrow();
	expect(await service.listSessions(team.id)).toEqual([]);
	await third.close();
}, 60000);

it("成员目录和原文件不接受物理别名", async () => {
	const { id, team, document, workspace, bind } = await fixture();
	const target = await mkdtemp(join(entries, "outside-"));
	await symlink(target, join(workspace.cwd, "members"), "junction");
	const first = bind();
	await expect(first.service.create(team, document, workspace)).rejects.toThrow();
	await expect(stat(join(target, id))).rejects.toMatchObject({ code: "ENOENT" });
	await first.runtime.close();
	const other = await fixture();
	const second = other.bind();
	const created = await second.service.create(other.team, other.document, other.workspace);
	await second.runtime.close();
	await link(created.memberRuntime[other.team.leaderMemberId]!.sessionPath, join(target, "alias"));
	await expect(other.bind(true).service.read(other.id, created.coordinationRuntime!.sessionPath)).rejects.toThrow();
}, 60000);

it("成员历史不能借会话头或私有会话路径重定向授权", async () => {
	const { team, workspace, document, bind } = await fixture();
	const first = bind();
	const session = await first.service.create(team, document, workspace);
	const path = session.memberRuntime[team.leaderMemberId]!.sessionPath;
	await first.runtime.close();
	const outside = join(workspace.cwd, ".tengen", "original.jsonl");
	const restore = bind(true);
	const swapped = {
		...session,
		memberRuntime: {
			...session.memberRuntime,
			[team.leaderMemberId]: { ...session.memberRuntime[team.leaderMemberId]!, sessionPath: outside },
		},
	};
	expect(() => restore.ledger.validate(swapped, session.coordinationRuntime!.sessionPath)).toThrow();
	expect(() =>
		restore.ledger.validate({ ...session, cwd: outside }, session.coordinationRuntime!.sessionPath),
	).toThrow();
	expect(path).not.toEqual(outside);
	await expect(stat(outside)).rejects.toMatchObject({ code: "ENOENT" });
}, 60000);
it("公开失败回复不携带私有推理、签名或原始服务响应，工具轨迹只读", async () => {
	const { id, bind } = await fixture();
	const host = bind();
	const { sessionPath } = await host.ledger.open(id);
	const model = (await provider(new Map(), new Map())).model;
	const message = publicAssistantMessage({
		...createAssistantMessage({ api: model.api, provider: model.provider, model: model.id }, { stopReason: "error" }),
		content: [
			{ type: "thinking", thinking: "private" },
			{ type: "toolCall", name: "read", id: "call", arguments: {}, thoughtSignature: "private" },
			{ type: "text", text: "已完成部分", textSignature: "private" },
		],
		failure: {
			code: "AI_TRANSPORT_FAILED",
			message: "EOF",
			retryable: true,
			responseBodyPreview: "private",
			url: "https://private.invalid",
		},
	});
	expect(JSON.stringify(message)).not.toContain("private");
	await host.runtime.appendConversationMessage(id, {
		id: "partial",
		kind: "agent",
		turnId: "t",
		timestamp: message.timestamp,
		author: { kind: "agent", id: "member" },
		message,
	});
	await host.runtime.close();
	const preview = await bind(true).ledger.preview(id, sessionPath);
	expect(preview.entries).toMatchObject([
		{
			kind: "agent",
			message: {
				stopReason: "error",
				content: [
					{ type: "toolCall", name: "read" },
					{ type: "text", text: "已完成部分" },
				],
				failure: { code: "AI_TRANSPORT_FAILED" },
			},
		},
	]);
}, 60000);

it("首位成员初始化失败时保留可重开的准备记录，不用同一身份重建账本", async () => {
	const options = { failMember: true };
	const { id, bind, team, document, workspace } = await fixture(options);
	const first = bind();
	const paths: string[] = [];
	const opened = first.ledger.open;
	vi.spyOn(first.ledger, "open").mockImplementation(async (...args) => {
		const result = await opened(...args);
		paths.push(result.sessionPath);
		return result;
	});
	await expect(first.service.create(team, document, workspace)).rejects.toThrow();
	await first.runtime.close();
	options.failMember = false;
	const second = bind(true);
	const session = await second.service.read(id, paths[0]);
	expect(session.runtimeStatus).toBe("failed");
	await second.service.warmup(id, team, document);
	expect((await second.service.read(id)).runtimeStatus).toBe("ready");
	await second.service.abort(id);
}, 60000);

it("冷开时团队定义不可用也会交还写锁，不在旧宿主缓存半恢复状态", async () => {
	const { id, document, team, workspace, bind } = await fixture();
	const first = bind();
	const created = await first.service.create(team, document, workspace);
	const path = created.coordinationRuntime!.sessionPath;
	await first.runtime.close();
	const failed = bind(true);
	const missing = new AgentTeamSessionService({
		ledger: failed.ledger,
		readDocument: async () => ({ ...document, teams: [] }),
	});
	await expect(missing.read(id, path)).rejects.toThrow(/could not be loaded/);
	expect(failed.runtime.getSessionPath(id)).toBeUndefined();
	const other = bind(true);
	expect((await other.service.read(id, path)).id).toEqual(id);
	await other.service.abort(id);
}, 60000);

it.each(["hot", "cold", "removed", "conflict"])(
	"成员回复落库之后丢失发布确认，只补原发布记录：%s",
	async (mode) => {
		const { id, document, team, workspace, requests, bind } = await fixture();
		const first = bind();
		const session = await first.service.create(team, document, workspace);
		const path = session.coordinationRuntime!.sessionPath;
		const write = first.runtime.appendConversationMessage.bind(first.runtime);
		const fault = vi.spyOn(first.runtime, "appendConversationMessage").mockImplementation(async (target, record) => {
			const result = await write(
				target,
				mode === "conflict" && record.kind === "agent"
					? { ...record, author: { ...record.author, id: "foreign" } }
					: record,
			);
			if (record.kind === "agent") throw new Error("publication acknowledgement lost");
			return result;
		});
		const source =
			mode === "removed" ? team.members.find((m) => m.id !== team.leaderMemberId)!.id : team.leaderMemberId;
		const input = { requestId: "after-commit", text: "只执行一次", targetMemberIds: [source] };
		await expect(first.service.send(id, input)).rejects.toThrow(/acknowledgement/);
		fault.mockRestore();
		const before = await first.service.readSnapshot(id);
		expect(before.messages).toHaveLength(2);
		expect((await first.service.readCollaborationState(id)).publications[0]?.state).toBe("prepared");
		if (mode === "hot") {
			await first.service.send(id, input);
			expect(requests).toHaveLength(1);
			expect((await first.service.readCollaborationState(id)).attempts).toHaveLength(1);
		}
		await first.runtime.close();
		const other = bind(
			true,
			"local",
			mode === "removed"
				? {
						...document,
						teams: [
							{ ...team, revision: team.revision + 1, members: team.members.filter((m) => m.id !== source) },
						],
					}
				: document,
		);
		await other.service.read(id, path);
		const state = await other.service.readCollaborationState(id);
		if (mode === "conflict") {
			expect(state.publications[0]?.state).toBe("needs-recovery");
			expect(state.workItems[0]?.state).not.toBe("completed");
			await expect(other.service.send(id, input)).rejects.toThrow();
			expect(requests).toHaveLength(1);
			await other.service.abort(id);
			return;
		}
		expect(state.publications).toMatchObject([{ state: "completed" }]);
		expect(state.workItems).toMatchObject([{ state: "completed" }]);
		if (mode !== "removed") await other.service.send(id, input);
		expect((await other.service.readSnapshot(id)).messages).toEqual(before.messages);
		expect(requests).toHaveLength(1);
		await other.service.abort(id);
	},
	60000,
);

it("撤权同步取消正在等待的成员，不再投递或发出新请求", async () => {
	const { id, bind, team, document, workspace, loop } = await fixture();
	loop.held.add(1);
	const host = bind();
	await host.service.create(team, document, workspace);
	const events: string[] = [];
	const subscription = host.service.subscribe(id, (e) => events.push(e.type));
	const done = host.service
		.send(id, { requestId: "in-flight", text: "合成", targetMemberIds: [team.leaderMemberId] })
		.then(
			() => "returned",
			() => "rejected",
		);
	await vi.waitFor(() => expect(loop.calls).toHaveLength(1), { timeout: 15000 });
	const count = events.length;
	host.lease.abort();
	expect(await done).toBe("rejected");
	subscription.unsubscribe();
	await host.runtime.close();
	await vi.waitFor(() => expect(loop.disconnected.has(1)).toBe(true));
	expect(events).toHaveLength(count);
	await expect(host.service.read(id)).rejects.toThrow();
}, 60000);

it("并发写入在入队时捕获内容，撤权后不追加且不留写者", async () => {
	const { id, bind } = await fixture();
	const first = bind();
	const { sessionPath } = await first.ledger.open(id);
	const record = { members: ["a"] };
	const queued = Promise.all([
		first.runtime.appendSessionMetadataEntry(id, "one", record),
		first.runtime.appendSessionMetadataEntry(id, "two", record),
	]);
	record.members.push("b");
	await queued;
	first.lease.abort();
	await expect(first.runtime.appendSessionMetadataEntry(id, "three", record)).rejects.toThrow();
	await first.runtime.close();
	const other = bind(true);
	const snapshot = await other.ledger.preview(id, sessionPath);
	expect(snapshot.entries).toMatchObject([
		{ customType: "one", data: { members: ["a"] } },
		{ customType: "two", data: { members: ["a"] } },
	]);
}, 60000);

it("团队消息与成员发布经独立账本，离线预览和只恢复重开不补发，拒绝冲突和越权", async () => {
	const { id, document, team, workspace, requests, bind } = await fixture();
	const first = bind();
	await expect(first.service.create(team, document, { ...workspace, id: "other" })).rejects.toThrow(/workspace/);
	const session = await first.service.create(team, document, workspace);
	const path = session.coordinationRuntime!.sessionPath;
	expect(path).toMatch(/session\.sqlite$/);
	const member = session.memberRuntime[team.leaderMemberId]!;
	expect(member.sessionPath).toMatch(/session\.sqlite$/);
	expect(first.runtime.readSessionActiveToolNames(member.sessionId)).toEqual([]);
	expect(first.runtime.readSessionAvailableModels(id)).toEqual([]);
	await expect(first.runtime.prompt(id, { text: "禁止执行" })).rejects.toBeDefined();
	await expect(first.service.setExecutionMode(id, "full-access")).rejects.toThrow(/sandbox/);
	await expect(first.service.deleteSession(id, "workspace-removal")).rejects.toThrow(/deletion/);
	const input = { requestId: "turn-one", text: "合成任务", targetMemberIds: [team.leaderMemberId] };
	await first.service.send(id, input);
	await first.service.renameSession(id, "合成项目");
	const before = await first.service.readSnapshot(id);
	expect(before.messages).toMatchObject([
		{ kind: "user", turnId: input.requestId, author: { id: "local-user" } },
		{
			kind: "agent",
			turnId: input.requestId,
			author: { id: team.leaderMemberId },
			message: { content: [{ text: "合成回复 1" }] },
		},
	]);
	expect(requests).toHaveLength(1);
	expect(requests[0]).toContain("agent_team_member_identity");
	expect(requests[0]).toContain(team.leaderMemberId);
	expect(JSON.parse(requests[0]!).tools ?? []).toEqual([]);
	const other = bind(true);
	await expect(other.ledger.open(id, path)).rejects.toThrow();
	await first.service.abort(id);
	await first.runtime.close();
	const wrong = bind(true, "unbound");
	await expect(wrong.service.readSnapshot(id, path)).rejects.toThrow();
	await expect(wrong.service.read(id, path)).rejects.toThrow();
	await wrong.runtime.close();
	await expect(other.service.createRecord(team, document, workspace)).rejects.toThrow();
	await expect(other.service.readSnapshot(randomUUID(), path)).rejects.toThrow();
	const preview = await other.service.readSnapshot(id, path);
	// 离线预览不能暗中接管写者；另一个已授权宿主仍可按原路径独占打开。
	const writer = bind(true);
	expect(await writer.ledger.open(id, path)).toEqual({ sessionId: id, sessionPath: path });
	await writer.runtime.close();
	expect(preview.messages).toEqual(before.messages);
	expect(preview.session.title).toBe("合成项目");
	await other.service.read(id, path);
	const collaboration = await other.service.readCollaborationState(id);
	expect(collaboration.workItems).toMatchObject([{ state: "completed" }]);
	expect(collaboration.publications).toMatchObject([{ state: "completed" }]);
	await other.service.send(id, input);
	await expect(other.service.send(id, { ...input, text: "冲突" })).rejects.toThrow(/different content/);
	await expect(other.service.read(id, `${path}.other`)).rejects.toThrow();
	expect((await other.service.readSnapshot(id)).messages).toEqual(before.messages);
	expect(requests).toHaveLength(1);
	await other.service.abort(id);
	other.lease.abort();
	await expect(other.service.readSnapshot(id)).rejects.toThrow();
	await other.runtime.close();
}, 60000);
