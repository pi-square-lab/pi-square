import {
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	readPendingHomeMigration,
	readTengenBootstrapPointer,
	toPortableTengenPath,
	writePendingHomeMigration,
	writeTengenBootstrapPointer,
} from "@tengen/action-rpc";
import { FileConversationRepository, resolveConversationFilePath } from "@tengen/runtime-node/conversation";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	cleanLegacyItemById,
	dismissLegacyItemById,
	executeColdHomeMigration,
	getStorageLocationOverview,
	preflightHomeMigration,
	updateCacheDirConfig,
} from "./home-migration-service.js";

const tempDirs: string[] = [];

function createTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "tengen-home-migration-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	vi.unstubAllEnvs();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

function encodeShard(value: string): string {
	return `--${value.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

function homeFixture() {
	const sandbox = createTempDir();
	const fromHome = join(sandbox, "old");
	const toHome = join(sandbox, "target");
	const bootstrapOptions = { env: { TENGEN_BOOTSTRAP_CONFIG_DIR: join(sandbox, "bootstrap") } };
	mkdirSync(fromHome);
	writeFileSync(join(fromHome, "desktop-config.json"), "{}");
	writeTengenBootstrapPointer({ tengenHome: fromHome }, bootstrapOptions);
	const plan = { fromHome, toHome, mode: "copy-and-switch", updateDirsFollowHome: true } as const;
	function seed(root: string, name: string) {
		const folder = join(root, name);
		mkdirSync(folder, { recursive: true });
		const file = join(folder, "owner");
		writeFileSync(file, "original");
		return file;
	}
	return { fromHome, toHome, plan, bootstrapOptions, seed };
}

describe("home-migration-service", () => {
	it.each([
		`workspace/sub/.tengen/sessions/${"a".repeat(64)}.pi`,
		`agent/sessions/shard/.session-admission-${"b".repeat(64)}`,
		"custom/physical-operations",
	])("预检通过后出现 %s 不再复制，冷启动保留原指针和数据", async (name) => {
		const { fromHome, toHome, plan, bootstrapOptions, seed } = homeFixture();
		const check = () => preflightHomeMigration(toHome, { currentHome: fromHome, env: {} });
		expect((await check()).ok).toBe(true);
		const pending = writePendingHomeMigration(plan, bootstrapOptions);
		const file = seed(fromHome, name);
		expect.soft(await check()).toMatchObject({ ok: false, reason: "managed-storage" });
		const report = await executeColdHomeMigration(pending, { bootstrapOptions });
		expect(report).toMatchObject({ status: "failed", error: "managed-storage", copiedFiles: 0 });
		expect(readPendingHomeMigration(bootstrapOptions)).toBeNull();
		expect(readTengenBootstrapPointer(bootstrapOptions)?.tengenHome).toBe(fromHome);
		expect(readFileSync(file, "utf8")).toBe("original");
		expect(existsSync(join(toHome, "desktop-config.json"))).toBe(false);
	});

	it.each(["workspace", ".tengen-migration-staging"])("冷迁移不得覆盖预检后目标已有的 %s", async (name) => {
		const { fromHome, toHome, plan, bootstrapOptions, seed } = homeFixture();
		seed(fromHome, "workspace");
		const file = seed(toHome, `${name}/physical-operations`);
		const report = await executeColdHomeMigration(writePendingHomeMigration(plan, bootstrapOptions), {
			bootstrapOptions,
		});
		expect(report.status).toBe("failed");
		expect(readFileSync(file, "utf8")).toBe("original");
		expect(readTengenBootstrapPointer(bootstrapOptions)?.tengenHome).toBe(fromHome);
	});

	it.each(["source", "target"])("提交前 %s 新增存储，不发布副本也不覆盖新内容", async (where) => {
		const { fromHome, toHome, plan, bootstrapOptions, seed } = homeFixture();
		seed(fromHome, "workspace");
		let marker: string | undefined;
		const report = await executeColdHomeMigration(writePendingHomeMigration(plan, bootstrapOptions), {
			bootstrapOptions,
			onProgress(event) {
				if (event.stage === "committing")
					marker = seed(where === "source" ? fromHome : toHome, `workspace/.creating-${"c".repeat(64)}`);
			},
		});
		expect(marker).toBeDefined();
		expect(report.status).toBe("failed");
		expect(readFileSync(marker!, "utf8")).toBe("original");
		expect(existsSync(join(toHome, "desktop-config.json"))).toBe(false);
		expect(readTengenBootstrapPointer(bootstrapOptions)?.tengenHome).toBe(fromHome);
	});

	it.each(["rewriting", "committing"])("%s 阶段暂存目录被替换，不发布或清空替代目录", async (stage) => {
		const { fromHome, toHome, plan, bootstrapOptions, seed } = homeFixture();
		const staging = join(toHome, ".tengen-migration-staging");
		const report = await executeColdHomeMigration(writePendingHomeMigration(plan, bootstrapOptions), {
			bootstrapOptions,
			onProgress(event) {
				if (event.stage !== stage) return;
				renameSync(staging, join(fromHome, "original-staging"));
				seed(staging, "keep");
			},
		});
		expect.soft(report.status).toBe("failed");
		expect(readFileSync(join(staging, "keep", "owner"), "utf8")).toBe("original");
		expect(readTengenBootstrapPointer(bootstrapOptions)?.tengenHome).toBe(fromHome);
	});

	it("预检和冷迁移都保护待合并旧 userData 的独立存储", async () => {
		const { fromHome, toHome, plan, bootstrapOptions, seed } = homeFixture();
		const legacyUserDataDir = join(fromHome, "..", "legacy");
		const file = seed(legacyUserDataDir, "custom/physical-operations");
		expect
			.soft(await preflightHomeMigration(toHome, { currentHome: fromHome, legacyUserDataDir, env: {} }))
			.toMatchObject({ ok: false, reason: "managed-storage" });
		const pending = writePendingHomeMigration({ ...plan, legacyUserDataDir }, bootstrapOptions);
		expect(await executeColdHomeMigration(pending, { bootstrapOptions })).toMatchObject({
			status: "failed",
			error: "managed-storage",
		});
		expect(readFileSync(file, "utf8")).toBe("original");
		expect(readTengenBootstrapPointer(bootstrapOptions)?.tengenHome).toBe(fromHome);
	});

	it("重启时已选数据目录消失，不得切换到空目录或登记原目录供清理", async () => {
		const { fromHome, toHome, plan, bootstrapOptions } = homeFixture();
		mkdirSync(toHome);
		writeFileSync(join(toHome, "desktop-config.json"), "{}");
		const pending = writePendingHomeMigration({ ...plan, mode: "switch-existing" }, bootstrapOptions);
		rmSync(toHome, { recursive: true });
		const report = await executeColdHomeMigration(pending, { bootstrapOptions });
		expect(report.status).toBe("failed");
		expect(readTengenBootstrapPointer(bootstrapOptions)?.tengenHome).toBe(fromHome);
		expect(existsSync(toHome)).toBe(false);
	});

	it("旧清理记录本身就是受管族时拒绝回收", async () => {
		const { fromHome, toHome, bootstrapOptions, seed } = homeFixture();
		const family = `${"f".repeat(64)}.pi`;
		const file = seed(toHome, family);
		writeTengenBootstrapPointer(
			{
				tengenHome: fromHome,
				legacyCleanupItems: [
					{
						id: "family",
						kind: "update-cache",
						path: join(toHome, family),
						migratedAt: "2026-12-11T10:00:00.000Z",
					},
				],
			},
			bootstrapOptions,
		);
		const result = await cleanLegacyItemById("family", {
			activeHome: fromHome,
			activeUserDataDir: join(fromHome, "electron-user-data"),
			activeUpdateCacheDir: join(fromHome, "updates"),
			bootstrapOptions,
		});
		expect(result).toMatchObject({ ok: false, freedBytes: 0, error: "managed-storage" });
		expect(readFileSync(file, "utf8")).toBe("original");
	});

	it("切换已有目录不搬运会话，旧目录回收不能删除受管存储，允许忽略提示", async () => {
		const { fromHome, toHome, plan, bootstrapOptions, seed } = homeFixture();
		const file = seed(fromHome, "workspace/custom/physical-operations");
		mkdirSync(toHome);
		writeFileSync(join(toHome, "desktop-config.json"), "{}");
		expect(await preflightHomeMigration(toHome, { currentHome: fromHome, env: {} })).toMatchObject({
			ok: true,
			hasExistingTengenData: true,
		});
		const pending = writePendingHomeMigration({ ...plan, mode: "switch-existing" }, bootstrapOptions);
		expect(await executeColdHomeMigration(pending, { bootstrapOptions })).toMatchObject({
			status: "success",
			copiedFiles: 0,
		});
		const pointer = () => readTengenBootstrapPointer(bootstrapOptions);
		expect(pointer()?.tengenHome).toBe(toHome);
		const id = pointer()!.legacyCleanupItems!.find((item) => item.kind === "tengen-home")!.id;
		const result = await cleanLegacyItemById(id, {
			activeHome: toHome,
			activeUserDataDir: join(toHome, "electron-user-data"),
			activeUpdateCacheDir: join(toHome, "updates"),
			bootstrapOptions,
		});
		expect(result).toMatchObject({ ok: false, freedBytes: 0, error: "managed-storage" });
		expect(pointer()?.legacyCleanupItems).toContainEqual(expect.objectContaining({ id }));
		dismissLegacyItemById(id, bootstrapOptions);
		expect(pointer()?.legacyCleanupItems?.some((item) => item.id === id)).not.toBe(true);
		expect(readFileSync(file, "utf8")).toBe("original");
	});
	it("validates preflight rules for env-override, same/nested/install overlap, non-empty, and existing data", async () => {
		const sandbox = createTempDir();
		const currentHome = join(sandbox, "current-home");
		const installDir = join(sandbox, "install-dir");
		const nonEmpty = join(sandbox, "non-empty");
		const existingHome = join(sandbox, "existing-tengen");
		const validTarget = join(sandbox, "valid-target");
		mkdirSync(currentHome, { recursive: true });
		mkdirSync(installDir, { recursive: true });
		mkdirSync(nonEmpty, { recursive: true });
		mkdirSync(existingHome, { recursive: true });
		writeFileSync(join(nonEmpty, "unrelated.txt"), "hello", "utf8");
		writeFileSync(join(existingHome, "desktop-config.json"), "{}", "utf8");

		const envBlocked = await preflightHomeMigration(validTarget, {
			currentHome,
			installDir,
			env: { TENGEN_HOME: currentHome },
		});
		expect(envBlocked.ok).toBe(false);
		expect(envBlocked.reason).toBe("env-override");

		const same = await preflightHomeMigration(currentHome, { currentHome, installDir, env: {} });
		expect(same.reason).toBe("same-path");

		const nested = await preflightHomeMigration(join(currentHome, "sub"), { currentHome, installDir, env: {} });
		expect(nested.reason).toBe("nested-path");

		const overlapsInstall = await preflightHomeMigration(join(installDir, "data"), {
			currentHome,
			installDir,
			env: {},
		});
		expect(overlapsInstall.reason).toBe("overlaps-install-dir");

		const notEmpty = await preflightHomeMigration(nonEmpty, { currentHome, installDir, env: {} });
		expect(notEmpty.reason).toBe("target-not-empty");

		const existing = await preflightHomeMigration(existingHome, { currentHome, installDir, env: {} });
		expect(existing.ok).toBe(true);
		expect(existing.hasExistingTengenData).toBe(true);

		const ok = await preflightHomeMigration(validTarget, { currentHome, installDir, env: {} });
		expect(ok.ok).toBe(true);
		expect(ok.hasExistingTengenData).toBe(false);
	});

	it.each(["junction", "hardlink", "unchanged", "committing"])(
		"冷迁移不能通过暂存联接将会话改写到原目录：%s",
		async (kind) => {
			const { fromHome, toHome, plan, bootstrapOptions } = homeFixture();
			const sessions = join("conversation", ".tengen", "sessions");
			const root = join(fromHome, sessions);
			mkdirSync(root, { recursive: true });
			const path = join(root, "original.jsonl");
			const source = `${JSON.stringify({ type: "session", cwd: kind === "unchanged" ? "$TENGEN_HOME/workspace" : join(fromHome, "workspace") })}\n`;
			writeFileSync(path, source);
			const report = await executeColdHomeMigration(writePendingHomeMigration(plan, bootstrapOptions), {
				bootstrapOptions,
				onProgress(event) {
					if (event.stage !== (kind === "committing" ? "committing" : "rewriting")) return;
					const staged = join(toHome, ".tengen-migration-staging", sessions);
					renameSync(staged, `${staged}-saved`);
					if (kind === "junction") symlinkSync(root, staged, "junction");
					else {
						mkdirSync(staged);
						linkSync(path, join(staged, "original.jsonl"));
					}
				},
			});
			expect(readFileSync(path, "utf8")).toBe(source);
			expect(report.status).toBe("failed");
			expect(readTengenBootstrapPointer(bootstrapOptions)?.tengenHome).toBe(fromHome);
		},
	);

	it.each(["absolute", "portable", "shard", "portable-shard", "portable-project", "portable-archived"])(
		"迁移原生分叉副本时父路径和种子一起便携化：%s",
		async (format) => {
			const { fromHome, toHome, plan, bootstrapOptions } = homeFixture();
			const shard = format.endsWith("shard");
			const project = join("workspace", "demo");
			const local = format === "portable-project" || format === "portable-archived";
			const sessions = shard
				? join("agent", "sessions", encodeShard(join(fromHome, project)))
				: join(local ? project : "conversation", ".tengen", "sessions");
			const external = join(fromHome, "..", "external");
			const externalRoot = join(external, ".tengen", "sessions");
			mkdirSync(externalRoot, { recursive: true });
			writeFileSync(
				join(fromHome, "desktop-config.json"),
				JSON.stringify({
					projects: [
						external,
						"ssh://server/project",
						...(format === "portable-project" ? [join(fromHome, project)] : []),
					],
					archivedProjects: format === "portable-archived" ? [{ path: "$TENGEN_HOME/workspace/demo" }] : [],
				}),
			);
			const destination = shard ? join("agent", "sessions", "--$TENGEN_HOME-workspace-demo--") : sessions;
			const rootDir = join(fromHome, sessions);
			mkdirSync(rootDir, { recursive: true });
			const parent = resolveConversationFilePath(rootDir, "parent");
			const path = resolveConversationFilePath(rootDir, "fork");
			const header = {
				recordType: "conversation.header",
				schemaVersion: 2,
				sessionId: "fork",
				createdAt: 2,
				parentEntryId: "question",
				parentSessionPath: format.startsWith("portable") ? toPortableTengenPath(parent, fromHome) : parent,
			};
			const seed = {
				recordType: "conversation.continuation.seed",
				schemaVersion: 2,
				sourceSessionId: "parent",
				sourceEntryId: "question",
				reason: "fork",
				activeLeafId: "question",
				entries: [
					{
						type: "message",
						id: "question",
						parentId: null,
						timestamp: new Date(1).toISOString(),
						message: { role: "user", content: parent, timestamp: 1 },
					},
					{
						type: "custom",
						customType: "fixture",
						id: "private",
						parentId: "question",
						timestamp: new Date(2).toISOString(),
						data: { sourceSessionPath: parent },
					},
				],
				sourceSessionPath: format === "portable-shard" ? header.parentSessionPath : parent,
			};
			const seedLine = (sourceSessionPath: string) =>
				JSON.stringify({ ...seed, sourceSessionPath }).replace('"entries":[', '"entries": [ ');
			const source = `${JSON.stringify(header)}\n${seedLine(seed.sourceSessionPath)}\r\n`;
			writeFileSync(
				parent,
				`${JSON.stringify({ recordType: "conversation.header", schemaVersion: 2, sessionId: "parent", createdAt: 1 })}\n`,
			);
			const expectedParent = toPortableTengenPath(
				resolveConversationFilePath(join(toHome, destination), "parent"),
				toHome,
			);
			const conflict = `${JSON.stringify({ ...header, sessionId: "conflict" })}\n${JSON.stringify({ ...seed, sourceSessionPath: format === "absolute" ? expectedParent : `${parent}.other` })}\n`;
			writeFileSync(resolveConversationFilePath(rootDir, "conflict"), conflict);
			const externalPath = resolveConversationFilePath(externalRoot, "fork");
			writeFileSync(externalPath, source);
			writeFileSync(path, source);
			const report = await executeColdHomeMigration(writePendingHomeMigration(plan, bootstrapOptions), {
				bootstrapOptions,
			});
			expect(report.status).toBe("success");
			expect(readFileSync(path, "utf8")).toBe(source);
			expect(readFileSync(externalPath, "utf8")).toBe(source);
			vi.stubEnv("TENGEN_HOME", toHome);
			const target = new FileConversationRepository({ rootDir: join(toHome, destination) });
			try {
				const document = await target.readDocument("fork");
				expect(document.identity.parentSessionPath).toBe(target.resolveConversationPath("parent"));
				expect((await target.readDocument("parent")).identity.sessionId).toBe("parent");
				expect(document.entries).toEqual(seed.entries);
				expect
					.soft(readFileSync(target.resolveConversationPath("fork"), "utf8").split("\n")[1])
					.toBe(`${seedLine(expectedParent)}\r`);
				await expect(target.readDocument("conflict")).rejects.toMatchObject({ code: "conversation_corrupt" });
			} finally {
				await target.close();
			}
		},
	);

	it("migrates data cold, skips caches, upgrades legacy absolute paths, leaves source intact, and registers optional cleanup", async () => {
		const sandbox = createTempDir();
		const bootstrapDir = join(sandbox, "bootstrap");
		const fromHome = join(sandbox, "old-home");
		const toHome = join(sandbox, "new-home");
		const bootstrapOptions = { env: { TENGEN_BOOTSTRAP_CONFIG_DIR: bootstrapDir } };

		// Seed realistic legacy TENGEN_HOME
		const managedProject = join(fromHome, "workspace", "demo-app");
		const managedSession = join(fromHome, "conversation", ".tengen", "sessions", "s1.jsonl");
		const legacyShardDir = join(fromHome, "agent", "sessions", encodeShard(managedProject));

		mkdirSync(join(fromHome, "desktop-app"), { recursive: true });
		mkdirSync(join(fromHome, "conversation", ".tengen", "sessions"), { recursive: true });
		mkdirSync(join(fromHome, "agent"), { recursive: true });
		mkdirSync(legacyShardDir, { recursive: true });
		mkdirSync(join(managedProject, ".venv"), { recursive: true });
		mkdirSync(join(fromHome, "cache"), { recursive: true });
		mkdirSync(join(fromHome, "runtimes", ".npm-cache"), { recursive: true });

		writeFileSync(join(fromHome, "cache", "temp.bin"), "cache-bytes", "utf8");
		writeFileSync(join(fromHome, "runtimes", ".npm-cache", "pkg.tgz"), "npm-cache", "utf8");
		writeFileSync(join(managedProject, ".venv", "pyvenv.cfg"), "home = C:\\Python311", "utf8");

		writeFileSync(
			join(fromHome, "desktop-config.json"),
			JSON.stringify({
				workspacePath: join(fromHome, "workspace"),
				projects: [{ path: managedProject }, { path: "E:\\External\\repo" }],
			}),
			"utf8",
		);
		writeFileSync(
			join(fromHome, "spaces.v1.json"),
			JSON.stringify({
				schemaVersion: 1,
				revision: 1,
				data: {
					spaces: [{ id: "w", name: "W", icon: { kind: "lucide", value: "folder" } }],
					projects: { [managedProject]: "w" },
					conversations: { [managedSession]: "w" },
				},
				importedSources: [],
			}),
			"utf8",
		);
		writeFileSync(
			join(fromHome, "desktop-app", "session-pins.json"),
			JSON.stringify({ schemaVersion: 1, pins: [{ path: managedSession, pinnedAt: 10 }] }),
			"utf8",
		);
		writeFileSync(
			managedSession,
			`${JSON.stringify({ type: "session", cwd: join(fromHome, "conversation", "sub-1") })}\n{"type":"msg"}\n`,
			"utf8",
		);
		writeFileSync(
			join(legacyShardDir, "project-session.jsonl"),
			`${JSON.stringify({ recordType: "conversation.header", cwd: managedProject })}\n`,
			"utf8",
		);
		writeFileSync(
			join(fromHome, "agent", "mcp.json"),
			JSON.stringify({
				mcpServers: {
					localTool: { command: join(fromHome, "tools", "custom-mcp.exe") },
				},
			}),
			"utf8",
		);

		const report = await executeColdHomeMigration(
			{
				schemaVersion: 1,
				fromHome,
				toHome,
				mode: "copy-and-switch",
				updateDirsFollowHome: true,
				createdAt: "2026-12-11T10:00:00.000Z",
			},
			{ bootstrapOptions },
		);

		expect(report.status).toBe("success");
		// Rebuildable caches skipped
		expect(existsSync(join(toHome, "cache"))).toBe(false);
		expect(existsSync(join(toHome, "runtimes", ".npm-cache"))).toBe(false);

		// Portable rewrites verified
		const migratedConfig = JSON.parse(readFileSync(join(toHome, "desktop-config.json"), "utf8")) as {
			workspacePath?: string;
			projects: Array<{ path: string }>;
		};
		expect(migratedConfig.workspacePath).toBeUndefined();
		expect(migratedConfig.projects[0]?.path).toBe("$TENGEN_HOME/workspace/demo-app");
		expect(migratedConfig.projects[1]?.path).toBe("E:\\External\\repo");

		expect(readFileSync(join(toHome, "spaces.v1.json"), "utf8")).toContain("$TENGEN_HOME/workspace/demo-app");
		expect(readFileSync(join(toHome, "desktop-app", "session-pins.json"), "utf8")).toContain(
			"$TENGEN_HOME/conversation/.tengen/sessions/s1.jsonl",
		);
		expect(readFileSync(join(toHome, "conversation", ".tengen", "sessions", "s1.jsonl"), "utf8")).toContain(
			"$TENGEN_HOME/conversation/sub-1",
		);

		// Legacy shard renamed to portable shard name
		const expectedPortableShard = join(toHome, "agent", "sessions", "--$TENGEN_HOME-workspace-demo-app--");
		expect(existsSync(join(expectedPortableShard, "project-session.jsonl"))).toBe(true);

		// Warnings detected
		expect(report.pythonVenvWarnings).toContain("workspace/demo-app/.venv");
		expect(report.mcpConfigWarnings).toContain("localTool");

		// Source directory MUST NOT be deleted automatically
		expect(existsSync(join(fromHome, "desktop-config.json"))).toBe(true);

		// Pointer switched and old home registered for optional cleanup in Settings
		const pointer = readTengenBootstrapPointer(bootstrapOptions);
		expect(pointer?.tengenHome).toBe(toHome);
		expect(pointer?.updateCacheDir).toBe(join(toHome, "updates", "cache"));
		const overview = getStorageLocationOverview({
			tengenHome: toHome,
			userDataDir: join(toHome, "electron-user-data"),
			bootstrapOptions,
		});
		const legacyHomeEntry = overview.legacyCleanupItems.find((item) => item.kind === "tengen-home");
		expect(legacyHomeEntry?.path).toBe(fromHome);
		expect(legacyHomeEntry && legacyHomeEntry.bytes > 0).toBe(true);

		// Optional cleanup in Settings deletes old home cleanly
		const cleanResult = await cleanLegacyItemById(legacyHomeEntry!.id, {
			activeHome: toHome,
			activeUserDataDir: join(toHome, "electron-user-data"),
			activeUpdateCacheDir: join(toHome, "updates", "cache"),
			bootstrapOptions,
		});
		expect(cleanResult.ok).toBe(true);
		expect(cleanResult.freedBytes).toBeGreaterThan(0);
		expect(existsSync(fromHome)).toBe(false);
	});

	it("preserves home-pointer.json when cleaning legacy userData in overlapping %APPDATA%\\Tengen and blocks active path deletion", async () => {
		const sandbox = createTempDir();
		const overlappingDir = join(sandbox, "Roaming", "Tengen");
		const activeHome = join(sandbox, "D-TengenData");
		mkdirSync(join(overlappingDir, "Cache"), { recursive: true });
		mkdirSync(activeHome, { recursive: true });
		writeFileSync(join(overlappingDir, "Cache", "blob"), "old-cache-data", "utf8");
		writeFileSync(join(overlappingDir, "Local State"), "old-local-state", "utf8");

		const bootstrapOptions = { env: { TENGEN_BOOTSTRAP_CONFIG_DIR: overlappingDir } };
		writeTengenBootstrapPointer(
			{
				tengenHome: activeHome,
				legacyCleanupItems: [
					{
						id: "legacy-ud",
						kind: "legacy-user-data",
						path: overlappingDir,
						migratedAt: "2026-12-11T10:00:00.000Z",
						preserveBootstrapFiles: true,
					},
					{
						id: "dangerous-active",
						kind: "tengen-home",
						path: activeHome,
						migratedAt: "2026-12-11T10:00:00.000Z",
					},
				],
			},
			bootstrapOptions,
		);

		// Safety guardrail 1: refuse deleting active home even if somehow in cleanup list
		const blocked = await cleanLegacyItemById("dangerous-active", {
			activeHome,
			activeUserDataDir: join(activeHome, "electron-user-data"),
			activeUpdateCacheDir: join(activeHome, "updates", "cache"),
			bootstrapOptions,
		});
		expect(blocked.ok).toBe(false);
		expect(existsSync(activeHome)).toBe(true);

		// Safety guardrail 2: preserve home-pointer.json while deleting old Chromium data
		const cleaned = await cleanLegacyItemById("legacy-ud", {
			activeHome,
			activeUserDataDir: join(activeHome, "electron-user-data"),
			activeUpdateCacheDir: join(activeHome, "updates", "cache"),
			bootstrapOptions,
		});
		expect(cleaned.ok).toBe(true);
		expect(existsSync(join(overlappingDir, "Cache"))).toBe(false);
		expect(existsSync(join(overlappingDir, "Local State"))).toBe(false);
		expect(existsSync(join(overlappingDir, "home-pointer.json"))).toBe(true);

		// Dismiss removes remaining record without touching disk
		dismissLegacyItemById("dangerous-active", bootstrapOptions);
		expect(readTengenBootstrapPointer(bootstrapOptions)?.legacyCleanupItems).toBeUndefined();
	});

	it("updates custom update cache dir and registers previous non-empty cache dir for optional cleanup", () => {
		const sandbox = createTempDir();
		const bootstrapDir = join(sandbox, "bootstrap");
		const home = join(sandbox, "tengen-home");
		const oldCache = join(sandbox, "old-update-cache");
		const newCache = join(sandbox, "new-update-cache");
		mkdirSync(oldCache, { recursive: true });
		writeFileSync(join(oldCache, "installer.exe"), "binary", "utf8");

		const bootstrapOptions = { env: { TENGEN_BOOTSTRAP_CONFIG_DIR: bootstrapDir } };
		writeTengenBootstrapPointer(
			{ tengenHome: home, updateDirsFollowHome: false, updateCacheDir: oldCache },
			bootstrapOptions,
		);

		updateCacheDirConfig({ followHome: false, customDir: newCache }, { tengenHome: home, bootstrapOptions });

		const pointer = readTengenBootstrapPointer(bootstrapOptions);
		expect(pointer?.updateCacheDir).toBe(newCache);
		expect(pointer?.updateDirsFollowHome).toBe(false);
		expect(pointer?.legacyCleanupItems?.some((item) => item.kind === "update-cache" && item.path === oldCache)).toBe(
			true,
		);
	});
});
