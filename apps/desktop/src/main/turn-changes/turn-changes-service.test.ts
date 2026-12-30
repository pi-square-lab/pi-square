import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TurnFileChangesRecord } from "@pi-square/runtime-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TurnChangesStateUpdatedEvent } from "../../shared/turn-changes.js";
import { TurnChangesService } from "./turn-changes-service.js";
import { NodeTurnSnapshotStore } from "./turn-snapshot-store.js";

function sha256(text: string): string {
	return createHash("sha256").update(Buffer.from(text, "utf-8")).digest("hex");
}

const host = vi.hoisted(() => ({
	resolveManagedSession: vi.fn(),
	managedHistorySignal: vi.fn(),
	readDesktopHistoryPage: vi.fn(),
	resolveSearchAccess: vi.fn(),
	readOnlyRecordsFor: vi.fn(),
	onTeamClaim: vi.fn(),
}));
vi.mock("../runtime.js", () => ({ getSharedRuntime: () => host }));
vi.mock("../conversations/desktop-conversation-service.js", () => ({ getDesktopConversationService: () => host }));
vi.mock("../i18n/index.js", () => ({ mainT: (key: string) => key }));

function publish(record: TurnFileChangesRecord) {
	host.readDesktopHistoryPage.mockImplementation(async (_path: string, { before }: { before?: string }) =>
		before === "older"
			? { revision: 2, total: 2, entries: [{ type: "turn_file_changes", changes: record }] }
			: { revision: 2, total: 2, entries: [{ type: "custom_marker" }], before: "older" },
	);
}

describe("TurnChangesService and NodeTurnSnapshotStore", () => {
	let workspace: string;
	let snapshotRoot: string;
	let sessionPath: string;
	let store: NodeTurnSnapshotStore;
	let events: TurnChangesStateUpdatedEvent[];
	let service: TurnChangesService;

	beforeEach(() => {
		workspace = mkdtempSync(join(import.meta.dirname, ".tc-ws-"));
		snapshotRoot = mkdtempSync(join(import.meta.dirname, ".tc-snaps-"));
		sessionPath = join(snapshotRoot, "branch-1");
		host.resolveManagedSession.mockImplementation(async (path: string) => ({
			id: path === sessionPath ? "branch-1" : "branch-2",
			path,
			cwd: workspace,
			agentId: "agent",
		}));
		host.managedHistorySignal.mockReturnValue(new AbortController().signal);
		host.resolveSearchAccess.mockResolvedValue({ readHistory: true, resume: true });
		host.readDesktopHistoryPage.mockResolvedValue({ revision: 0, total: 0, entries: [] });
		store = new NodeTurnSnapshotStore({ rootDir: join(snapshotRoot, "store") });
		events = [];
		service = new TurnChangesService({
			snapshotStore: store,
			onStateUpdated: (event) => events.push(event),
		});
	});

	afterEach(() => {
		rmSync(workspace, { recursive: true, force: true });
		rmSync(snapshotRoot, { recursive: true, force: true });
	});

	it("generates unified diff, reverts and restores files, and blocks overwrite on external edits unless forced", async () => {
		const beforeText = "one\ntwo\nthree\n";
		const afterText = "one\nTWO\nthree\nfour\n";
		const freshText = "export const fresh = true;\n";
		writeFileSync(join(workspace, "app.ts"), afterText);
		writeFileSync(join(workspace, "fresh.ts"), freshText);

		const beforeBlob = await store.putBlob(sessionPath, Buffer.from(beforeText, "utf-8"));
		const afterBlob = await store.putBlob(sessionPath, Buffer.from(afterText, "utf-8"));
		const freshBlob = await store.putBlob(sessionPath, Buffer.from(freshText, "utf-8"));

		const record: TurnFileChangesRecord = {
			schemaVersion: 1,
			turnId: "turn-1",
			cwd: workspace,
			additions: 3,
			deletions: 1,
			files: [
				{
					path: "app.ts",
					status: "M",
					additions: 2,
					deletions: 1,
					binary: false,
					beforeBlobId: beforeBlob,
					afterBlobId: afterBlob,
					beforeHash: sha256(beforeText),
					afterHash: sha256(afterText),
					reversible: true,
				},
				{
					path: "fresh.ts",
					status: "A",
					additions: 1,
					deletions: 0,
					binary: false,
					beforeBlobId: null,
					afterBlobId: freshBlob,
					beforeHash: null,
					afterHash: sha256(freshText),
					reversible: true,
				},
			],
		};
		publish(record);

		const diffMod = await service.getFileDiff({ sessionPath, turnId: "turn-1", path: "app.ts" });
		expect(diffMod.status).toBe("ok");
		if (diffMod.status === "ok") {
			expect(diffMod.patch).toContain("diff --git a/app.ts b/app.ts");
			expect(diffMod.patch).toContain("-two");
			expect(diffMod.patch).toContain("+TWO");
			expect(diffMod.patch).toContain("+four");
		}

		const diffAdd = await service.getFileDiff({ sessionPath, turnId: "turn-1", path: "fresh.ts" });
		expect(diffAdd.status).toBe("ok");
		if (diffAdd.status === "ok") {
			expect(diffAdd.patch).toContain("new file mode 100644");
			expect(diffAdd.patch).toContain("--- /dev/null");
			expect(diffAdd.patch).toContain("+export const fresh = true;");
		}

		// Revert both files
		const reverted = await service.applyFiles({
			sessionPath,
			cwd: workspace,
			turnId: "turn-1",
			paths: ["app.ts", "fresh.ts"],
			direction: "revert",
		});
		expect(reverted).toEqual({ status: "done", revertedPaths: ["app.ts", "fresh.ts"] });
		expect(readFileSync(join(workspace, "app.ts"), "utf-8")).toBe(beforeText);
		expect(existsSync(join(workspace, "fresh.ts"))).toBe(false);
		expect(events).toHaveLength(1);

		// Restore both files
		const restored = await service.applyFiles({
			sessionPath,
			cwd: workspace,
			turnId: "turn-1",
			paths: ["app.ts", "fresh.ts"],
			direction: "restore",
		});
		expect(restored).toEqual({ status: "done", revertedPaths: [] });
		expect(readFileSync(join(workspace, "app.ts"), "utf-8")).toBe(afterText);
		expect(readFileSync(join(workspace, "fresh.ts"), "utf-8")).toBe(freshText);

		// Simulate manual external edit after turn ended
		writeFileSync(join(workspace, "app.ts"), "user edited afterwards\n");
		const conflict = await service.applyFiles({
			sessionPath,
			cwd: workspace,
			turnId: "turn-1",
			paths: ["app.ts"],
			direction: "revert",
		});
		expect(conflict).toEqual({ status: "conflict", paths: ["app.ts"] });
		expect(readFileSync(join(workspace, "app.ts"), "utf-8")).toBe("user edited afterwards\n");

		// Forced revert overrides after user confirmation
		const forced = await service.applyFiles({
			sessionPath,
			cwd: workspace,
			turnId: "turn-1",
			paths: ["app.ts"],
			direction: "revert",
			force: true,
		});
		expect(forced).toEqual({ status: "done", revertedPaths: ["app.ts"] });
		expect(readFileSync(join(workspace, "app.ts"), "utf-8")).toBe(beforeText);
	});

	it("rejects paths escaping the workspace root and isolates state across sessions", async () => {
		const blob = await store.putBlob(sessionPath, Buffer.from("x", "utf-8"));
		publish({
			schemaVersion: 1,
			turnId: "t1",
			cwd: workspace,
			additions: 1,
			deletions: 0,
			files: [
				{
					path: "../escape.txt",
					status: "A",
					additions: 1,
					deletions: 0,
					binary: false,
					beforeBlobId: null,
					afterBlobId: blob,
					beforeHash: null,
					afterHash: sha256("x"),
					reversible: true,
				},
			],
		});
		await expect(
			service.applyFiles({
				sessionPath,
				cwd: workspace,
				turnId: "t1",
				paths: ["../escape.txt"],
				direction: "revert",
			}),
		).rejects.toThrow(/escapes workspace root/);

		// Save feedback for session 1 and verify session 2 does not see it
		await service.saveFeedback({
			sessionPath,
			turnId: "t1",
			feedback: {
				note: "fix naming",
				comments: [
					{
						id: "c1",
						path: "app.ts",
						side: "additions",
						start: 2,
						end: 2,
						body: "nit",
						excerpt: ["TWO"],
					},
				],
			},
		});
		const state1 = await service.getSessionState(sessionPath);
		const state2 = await service.getSessionState(join(snapshotRoot, "branch-2"));
		expect(state1.turns.t1.feedback.note).toBe("fix naming");
		expect(state1.turns.t1.feedback.comments).toHaveLength(1);
		expect(state2.turns).toEqual({});

		// Deleting session cleans up snapshots and review state
		await store.deleteSessionSnapshots(sessionPath);
		expect(await store.getBlob(sessionPath, blob)).toBeNull();
		expect((await service.getSessionState(sessionPath)).turns).toEqual({});
	});

	it("不采信请求的文件、快照和工作区，也不向旧路径交付审阅状态", async () => {
		const path = "created.txt";
		writeFileSync(join(workspace, path), "x");
		const blob = await store.putBlob(sessionPath, Buffer.from("x"));
		const item = {
			path,
			status: "A" as const,
			additions: 1,
			deletions: 0,
			binary: false,
			beforeBlobId: null,
			afterBlobId: blob,
			beforeHash: null,
			afterHash: blob,
			reversible: true,
		};
		const request = {
			sessionPath,
			cwd: workspace,
			turnId: "unknown",
			paths: [path],
			direction: "revert" as const,
			items: [item],
		};
		await expect(service.getFileDiff({ ...request, path, item })).resolves.toEqual({ status: "not-found" });
		await expect(service.applyFiles(request)).rejects.toThrow();
		publish({ schemaVersion: 1, turnId: "unknown", cwd: snapshotRoot, additions: 1, deletions: 0, files: [item] });
		await expect(service.applyFiles({ ...request, cwd: snapshotRoot, force: true })).rejects.toThrow();
		publish({ schemaVersion: 1, turnId: "unknown", cwd: workspace, additions: 1, deletions: 0, files: [item] });
		await expect(service.applyFiles({ ...request, paths: ["other"], force: true })).rejects.toThrow();
		await expect(service.applyFiles({ ...request, paths: [".tengen/old.jsonl"], force: true })).rejects.toThrow(
			/escapes/,
		);
		linkSync(join(workspace, path), join(workspace, "other"));
		await expect(service.applyFiles({ ...request, force: true })).rejects.toThrow(/escapes/);
		expect(readFileSync(join(workspace, path), "utf8")).toBe("x");
		await expect(service.getSessionState(join(workspace, ".tengen", "old.jsonl"))).rejects.toThrow();
		expect(events).toEqual([]);
	});

	it("拒绝损坏的快照，强制恢复也不能覆盖工作区或更新审阅状态", async () => {
		const path = "sample.txt";
		const before = await store.putBlob(sessionPath, Buffer.from("before"));
		const after = await store.putBlob(sessionPath, Buffer.from("after"));
		const item = {
			path,
			status: "M" as const,
			additions: 1,
			deletions: 1,
			binary: false,
			reversible: true,
			beforeBlobId: before,
			beforeHash: before,
			afterBlobId: after,
			afterHash: after,
		};
		const turnId = "damaged";
		publish({ schemaVersion: 1, turnId, cwd: workspace, additions: 1, deletions: 1, files: [item] });
		const root = join(snapshotRoot, "store");
		writeFileSync(join(root, readdirSync(root)[0], "blobs", before), "broken");
		writeFileSync(join(workspace, path), "after");
		await expect(
			service.applyFiles({ sessionPath, cwd: workspace, paths: [path], turnId, direction: "revert", force: true }),
		).rejects.toThrow();
		expect(readFileSync(join(workspace, path), "utf8")).toBe("after");
		expect(await service.getFileDiff({ sessionPath, turnId, path })).toEqual({ status: "missing-snapshot" });
		expect(events).toEqual([]);
	});

	it("只读或撤权时拒绝快照变更和迟到的反馈", async () => {
		const request = { sessionPath, turnId: "t1", feedback: { note: "draft", comments: [] } };
		host.resolveSearchAccess.mockResolvedValue({ readHistory: true, resume: false });
		await expect(service.saveFeedback(request)).rejects.toThrow();
		host.resolveSearchAccess.mockResolvedValue({ readHistory: true, resume: true });
		const lease = new AbortController();
		host.managedHistorySignal.mockReturnValue(lease.signal);
		vi.spyOn(store, "readSessionState").mockImplementationOnce(async () => {
			lease.abort();
			return { turns: {} };
		});
		await expect(service.getSessionState(sessionPath)).rejects.toThrow();
		expect(events).toEqual([]);
	});

	it("returns before and after base64 payloads for binary turn snapshots", async () => {
		const store = new NodeTurnSnapshotStore({ rootDir: snapshotRoot });
		const service = new TurnChangesService({ snapshotStore: store });
		const beforeBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01]);
		const afterBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00, 0x02]);
		const beforeBlobId = await store.putBlob(sessionPath, beforeBytes);
		const afterBlobId = await store.putBlob(sessionPath, afterBytes);
		publish({
			schemaVersion: 1,
			turnId: "turn-bin",
			cwd: workspace,
			additions: 0,
			deletions: 0,
			files: [
				{
					path: "report.docx",
					status: "M",
					additions: 0,
					deletions: 0,
					binary: true,
					beforeBlobId,
					afterBlobId,
					beforeHash: sha256(Buffer.from(beforeBytes).toString("latin1")),
					afterHash: sha256(Buffer.from(afterBytes).toString("latin1")),
					reversible: true,
				},
			],
		});

		const diff = await service.getFileDiff({ sessionPath, turnId: "turn-bin", path: "report.docx" });
		expect(diff).toEqual({
			status: "binary",
			beforeBase64: Buffer.from(beforeBytes).toString("base64"),
			afterBase64: Buffer.from(afterBytes).toString("base64"),
		});
	});
});
