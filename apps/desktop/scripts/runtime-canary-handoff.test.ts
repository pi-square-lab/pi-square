import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { codingAgentSessionShardPath } from "@pi-square/coding-agent/bootstrap";
import { expect, it } from "vitest";
import { DesktopRuntimeHost } from "../src/main/agent-runtime/desktop-runtime-host.js";
import { entries, provider } from "../src/main/agent-runtime/managed-model.fixture.js";
import { createManagedDesktopProject } from "../src/main/agent-runtime/managed-project.js";
import { RUNTIME_CANARY_MCP_PROMPT, RUNTIME_CANARY_RESTART_PROMPT } from "../src/main/app-debug/runtime-canary/contracts.js";
import { canaryEvidence } from "../src/main/app-debug/runtime-canary/evidence.js";
import { verifyCanaryHandoff } from "./runtime-canary-handoff.js";

it("checks physical writer release before restart and after final shutdown without granting history access", async () => {
	const fixture = await mkdtemp(join(entries, "handoff-"));
	const home = join(fixture, "home");
	const cwd = join(fixture, "workspace");
	await mkdir(cwd);
	const project = codingAgentSessionShardPath(cwd, join(home, "agent"));
	const grant = new AbortController();
	const { model, calls } = await provider(new Map(), new Map());
	async function open(directory: string, ids: string[]) {
		await mkdir(directory, { recursive: true });
		const durable = createManagedDesktopProject({
			entries, directory, model, executionMode: "sandbox", useProxy: false,
			scope: { cwd, family: ids[0], agentId: "coding-agent", subject: "isolated", revision: "v1" },
			leases: new Map(ids.map(id => [id, grant.signal])), resolveCredential: async () => "isolated",
		});
		return new DesktopRuntimeHost({
			durable, sessionBackend: { async createAssembly() { throw new Error("Unexpected fallback"); } },
			decoratePromptRequest: async (_, request) => request,
		});
	}
	async function create(directory: string, id: string) {
		const runtime = await open(directory, [id]);
		try {
			const session = await runtime.createConversation({ cwd, sessionDir: directory, executionMode: "sandbox", sessionId: id });
			return { id, path: session.sessionPath! };
		} finally {
			await runtime.close();
		}
	}
	const batchId = "batch-task-canary";
	const batch = await create(join(cwd, "Runtime Canary Batch", ".pi-square", "sessions", batchId), batchId);
	const rounds = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
	for (const id of rounds) await create(join(home, "knowledges", "processing_records", ".pi-square", "sessions", id), id);
	const config = {cwd, sessionDir: project, executionMode: "sandbox" as const};
	const ids = ["family", "shared-1"];
	const first = await open(project, ids);
	const sessions: {id: string; path: string}[] = [];
	const input = { phase: "batch", sessions, rounds: rounds.slice(0, 2) };
	try {
		for (const id of ids) {
			const session = await first.createConversation({...config, sessionId: id});
			sessions.push({id, path:session.sessionPath!});
			await session.dispose();
		}
		sessions.push(batch);
		await first.createConversation({...config, sessionId: ids[0], sessionPath: sessions[0].path});
		await expect(verifyCanaryHandoff(home, entries, input, 2)).rejects.toThrow("directory read failed");
	} finally {
		await first.close();
	}
	await verifyCanaryHandoff(home, entries, { phase: "conversation", sessions: sessions.slice(0, 1), rounds: input.rounds }, 2);
	await verifyCanaryHandoff(home, entries, { phase: "scheduler", sessions: sessions.slice(0, 2), rounds: input.rounds }, 2);
	await verifyCanaryHandoff(home, entries, input, 2);
	await expect(verifyCanaryHandoff(home, entries, { ...input, sessions: sessions.slice(0, 2) }, 2)).rejects.toThrow();
	await expect(verifyCanaryHandoff(home, entries, { phase: "conversation", sessions: sessions.slice(0, 1), rounds }, 4)).rejects.toThrow("Incomplete Canary handoff");
	await expect(verifyCanaryHandoff(home, entries, {...input, rounds: [rounds[0],rounds[0]]}, 2)).rejects.toThrow();
	await expect(verifyCanaryHandoff(home, entries, {...input, rounds: [rounds[0],randomUUID()]}, 2)).rejects.toThrow();
	await expect(verifyCanaryHandoff(home, entries, {...input,sessions:[{...sessions[0], id:"other"}, sessions[1], batch]}, 2)).rejects.toThrow();
	await expect(verifyCanaryHandoff(home, entries, { phase: "final", sessions, rounds }, 4)).rejects.toThrow();
	const ordinary = await create(project, "shared-2");
	sessions.push(ordinary);
	await verifyCanaryHandoff(home, entries, { phase: "project", sessions, rounds: input.rounds }, 2);
	const projectHost = await open(project, [ordinary.id]);
	try {
		await projectHost.createConversation({ ...config, sessionId: ordinary.id, sessionPath: ordinary.path });
		await expect(verifyCanaryHandoff(home, entries, { phase: "project", sessions, rounds: input.rounds }, 2)).rejects.toThrow("directory read failed");
	} finally {
		await projectHost.close();
	}
	const second = await open(project, ids);
	try {
		const s = await second.createConversation({...config, sessionId: ids[0], sessionPath: sessions[0].path});
		const access = {readHistory:true, resume:true, rename:false, delete:false};
		const audit = canaryEvidence(home, {knowledgeRecords: undefined, onTeamClaim: () => undefined, resolveSearchAccess: async () => access}, second);
		const verify = () => audit.run({kind:"conversation", id: ids[0]}, {source:"local-server"});
		await s.prompt(RUNTIME_CANARY_RESTART_PROMPT);
		await expect(verify()).rejects.toThrow();
		await s.prompt(RUNTIME_CANARY_MCP_PROMPT);
		await expect(verify()).resolves.toEqual([{kind:"conversation", id: ids[0]}]);
		access.readHistory = false;
		await expect(verify()).rejects.toThrow();
		await expect(verifyCanaryHandoff(home, entries, {phase:"final", sessions, rounds}, 4)).rejects.toThrow("directory read failed");
	} finally {
		await second.close();
	}
	await verifyCanaryHandoff(home, entries, {phase:"final", sessions, rounds}, 4);
	expect(calls).toHaveLength(2);
}, 60000);
