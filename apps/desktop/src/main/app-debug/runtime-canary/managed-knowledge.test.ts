import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import * as knowledge from "@pi-square/runtime-knowledge";
import { expect, it, vi } from "vitest";
import { entries } from "../../agent-runtime/managed-model.fixture.js";
import { KnowledgeRoundController } from "../../knowledge/knowledge-round-controller.js";
import { createKnowledgeRecords } from "../../knowledge/managed-records.js";
import { beginRound, endRound } from "../../knowledge/raws-lock.js";
import {
	canaryProviderFailureSchema,
	RUNTIME_CANARY_KNOWLEDGE_NO_PAGE_SOURCE_PATH as empty,
	RUNTIME_CANARY_KNOWLEDGE_FAILURE_SOURCE_PATH as failed,
	RUNTIME_CANARY_KNOWLEDGE_PENDING_SOURCE_PATH as held,
	RUNTIME_CANARY_MODEL_ID,
	RUNTIME_CANARY_MODEL_KEY,
	RUNTIME_CANARY_MODEL_PROVIDER,
	runtimeCanaryKnowledgeContractSchema,
	RUNTIME_CANARY_KNOWLEDGE_SOURCE_PATH as sourcePath,
} from "./contracts.js";
import { canaryEvidence, isCanaryProfile, knowledgeOutcome } from "./evidence.js";
import { startRuntimeCanaryProvider } from "./provider.js";

vi.mock("../../logger.js", () => ({ getAppLogger: () => ({ info: vi.fn(), warn: vi.fn() }) }));
vi.mock("../../i18n/index.js", () => ({ mainT: (key: string) => key }));

it("does not register the probe for ordinary development, Debug, packaged or non-loopback hosts", () => {
	const env = {
		PI_SQUARE_CONFIG_DIR: ".pi-square-ui-fresh-00112233",
		PI_SQUARE_DESKTOP_DEV_URL: "http://127.0.0.1:1234",
		PI_SQUARE_UI_VERIFICATION: "1",
		PI_SQUARE_DESKTOP_RUNTIME_CANARY: "1",
	};
	expect(isCanaryProfile(false, env)).toBe(true);
	expect(isCanaryProfile(true, env)).toBe(false);
	for (const patch of [
		{ PI_SQUARE_CONFIG_DIR: ".pi-square-dev" },
		{ PI_SQUARE_CONFIG_DIR: ".pi-square-ui-debug-00112233" },
		{ PI_SQUARE_UI_VERIFICATION: "0" },
		{ PI_SQUARE_DESKTOP_RUNTIME_CANARY: "0" },
		{ PI_SQUARE_DESKTOP_DEV_URL: "https://example.invalid" },
	]) {
		expect(isCanaryProfile(false, { ...env, ...patch })).toBe(false);
	}
});

it("checks four isolated Canary scans through the bound reader without replaying a model request", async () => {
	const canary = await startRuntimeCanaryProvider(await mkdtemp(join(entries, "canary-")));
	const { knowledgeRoot: root, providerBaseUrl, requestLogPath } = canary.fixture;
	const cwd = knowledge.processingRecordsCwd(root);
	const notifications: object[] = [];
	const controller = new KnowledgeRoundController({
		getKnowledgeRoot: () => root,
		sessionCwd: cwd,
		sessionDir: join(cwd, ".pi-square", "sessions"),
		rawsLock: { begin: beginRound, end: endRound },
		logger: { info: vi.fn(), warn: vi.fn() },
		effects: {
			processingChanged: (value) => notifications.push({ type: "processing", value }),
			statusesChanged: () => notifications.push({ type: "statuses" }),
			recordProcessingRound: vi.fn(),
			recordProcessingUsage: vi.fn(),
			recordProcessingResult: vi.fn(),
			recordSnapshot: vi.fn(),
			reportDamagedPages: vi.fn(),
		},
	});
	const grant = new AbortController();
	const deadline = setTimeout(() => grant.abort(), 45000);
	const binding = {
		entries,
		root,
		subject: "isolated-canary",
		signal: grant.signal,
		model: {
			provider: RUNTIME_CANARY_MODEL_PROVIDER,
			id: RUNTIME_CANARY_MODEL_ID,
			api: "openai-responses" as const,
			baseUrl: providerBaseUrl,
			name: "Desktop Process Canary Model",
			input: ["text" as const],
			reasoning: false,
			contextWindow: 8000,
			maxTokens: 1000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		},
		verify: () => grant.signal.throwIfAborted(),
	};
	const scan = () =>
		controller.run(RUNTIME_CANARY_MODEL_KEY, 1, "off", {
			...binding,
			resolveCredential: async () => "runtime-canary-key",
			useProxy: false,
			authorize: (plan, model) =>
				plan.root === root && model === RUNTIME_CANARY_MODEL_KEY ? grant.signal : undefined,
		});
	const source = (name: string) => join(knowledge.rawsDir(root), name);
	const reader = createKnowledgeRecords(binding);
	const context = { source: "local-server" as const };
	const access = { readHistory: true, resume: false, rename: false, delete: false };
	const probe = (knowledgeRecords: typeof reader) =>
		canaryEvidence(canary.fixture.piSquareHome, {
			knowledgeRecords,
			onTeamClaim: () => undefined,
			resolveSearchAccess: async () => access,
		});
	try {
		await expect(scan()).resolves.toEqual({ skipped: false });
		const pages = (await knowledge.scanWikiPages(root)).pages;
		expect(pages).toMatchObject([
			{ frontmatter: { source_path: sourcePath, source_hash: canary.fixture.knowledgeSourceHash } },
		]);
		const [success] = await reader.list();
		const pendingRequest = { kind: "pending", success: success.id };
		await expect(probe(reader).run(pendingRequest, context)).rejects.toThrow();
		let observed: unknown;
		await writeFile(source(held), "pending", { flag: "wx" });
		const pending = scan();
		try {
			await expect.poll(() => readFile(requestLogPath, "utf8"), { timeout: 12000 }).toContain(held);
			observed = await probe(reader).run(pendingRequest, context);
			expect(await reader.list()).toHaveLength(1);
		} finally {
			await controller.abort();
			await pending;
		}
		const afterAbort = await reader.list();
		expect(afterAbort).toHaveLength(2);
		expect(observed).toEqual({ pending: afterAbort.find((row) => row.id !== success.id)?.id });
		await expect(probe(reader).run(pendingRequest, context)).rejects.toThrow();
		await rm(source(held));
		notifications.length = 0;
		await writeFile(source(failed), "failure", { flag: "wx" });
		await expect(scan()).rejects.toThrow();
		const injected = JSON.parse(await readFile(join(dirname(requestLogPath), "knowledge-failure.json"), "utf8"));
		expect(canaryProviderFailureSchema.parse(injected).statusCode).toBe(500);
		expect((await knowledge.readFailures(root)).entries).toEqual({});
		expect(await reader.list()).toHaveLength(3);
		await rm(source(failed));
		await writeFile(source(empty), "no page", { flag: "wx" });
		await expect(scan()).resolves.toEqual({ skipped: false });
		expect((await knowledge.readFailures(root)).entries).toMatchObject({
			[empty]: { attempts: 1, quarantined: false },
		});
		expect((await knowledge.scanWikiPages(root)).pages).toEqual(pages);
		const before = await readFile(requestLogPath, "utf8");
		expect(
			before
				.trim()
				.split("\n")
				.filter((line) => line.includes(failed)),
		).toHaveLength(1);
		const cold = createKnowledgeRecords(binding);
		const records = await cold.list();
		expect(records).toHaveLength(4);
		for (const record of records) {
			const page = await cold.readPage(record.path, record.id, { limit: 40 });
			expect(() => knowledgeOutcome("wrong-family", page.entries)).toThrow();
			if (page.entries.length > 1) {
				const mismatched = page.entries.map((entry, index) =>
					entry.type === "message" && index === 1 ? { ...entry, turnId: "wrong-turn" } : entry,
				);
				expect(() => knowledgeOutcome(record.id, mismatched)).toThrow();
			}
			expect(page.entries[0]).toMatchObject({ type: "message", messageId: record.id, message: { role: "user" } });
		}
		const request = { kind: "knowledge" };
		const definition = probe(cold);
		expect(() => definition.validateInput({ ...request, path: root })).toThrow();
		const result = await definition.run(request, context);
		expect(result).toEqual(
			expect.arrayContaining(
				["success", "aborted", "providerFailure", "noPage"].map((kind) => ({ kind, id: expect.any(String) })),
			),
		);
		expect(JSON.stringify(result)).not.toContain(root);
		grant.abort();
		await expect(definition.run(request, context)).rejects.toThrow();
		expect(await readFile(requestLogPath, "utf8")).toBe(before);
		expect(runtimeCanaryKnowledgeContractSchema.shape.notifications.parse(notifications)).toEqual(notifications);
	} finally {
		clearTimeout(deadline);
		grant.abort();
		await controller.abort();
		await reader.drain();
		await canary.close();
	}
}, 60000);
