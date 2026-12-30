import { link, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { verifyArtifacts } from "./artifact-validator.js";
import { BatchTaskService } from "./batch-task-service.js";
import { saveTaskState } from "./batch-task-state.js";

const config = vi.hoisted(() => ({
	workspacePath: "",
	projects: [] as { path: string; name: string }[],
	archivedProjects: [],
}));
vi.mock(import("node:fs/promises"), { spy: true });
vi.mock("../i18n/index.js", () => ({ mainT: (key: string) => key }));
vi.mock("../ipc/fs.js", () => ({
	readDesktopConfig: async () => config,
	updateDesktopConfig: async (change: (previous: typeof config) => typeof config) =>
		Object.assign(config, change(config)),
}));
vi.mock("../logger.js", () => ({ getAppLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }) }));
vi.mock("../app-monitor/app-monitor-service.js", () => ({ recordBatchProjectCreated: vi.fn() }));
vi.mock("../sandbox/capability.js", () => ({ assertSandboxAvailableForMode: vi.fn() }));
vi.mock("../webhook/index.js", () => ({ getWebhookManager: vi.fn() }));

afterEach(() => {
	vi.clearAllMocks();
	vi.unstubAllEnvs();
});

async function fixture() {
	const root = await mkdtemp(join(import.meta.dirname, ".batch-storage-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	vi.stubEnv("PI_SQUARE_HOME", join(root, "home"));
	config.workspacePath = join(root, "workspace");
	config.projects = [];
	await mkdir(config.workspacePath);
	const source = join(root, "source");
	await mkdir(source);
	const service = new BatchTaskService(() => {
		throw new Error("Unapproved execution");
	});
	const input = { name: "Reports", prompt: "review", concurrency: 1, folders: [source] };
	return { root, service, input, source };
}

function accesses(root: string) {
	return [lstat, stat, readdir, readFile, mkdir, writeFile]
		.flatMap((method) => vi.mocked(method).mock.calls.map(([path]) => String(path)))
		.filter((path) => path === root || path.startsWith(`${root}${sep}`));
}

async function seed(path: string) {
	const metadata = join(path, ".pi-square");
	await mkdir(metadata, { recursive: true });
	await writeFile(join(metadata, "meta.json"), JSON.stringify({ type: "batch", items: [] }));
	const state = join(metadata, "task-states.json");
	await writeFile(state, JSON.stringify({ task: { taskId: "task", status: "running", lastModified: 1 } }));
	return state;
}

it("启动仅发现合规项目并回写其运行状态，旧产品根、嵌套和祖先链接不读取也不登记", async () => {
	const { service, root } = await fixture();
	const current = join(config.workspacePath, "Reports");
	const validState = await seed(current);
	const legacy = join(config.workspacePath, "TengenData");
	const oldState = await seed(legacy);
	const nested = join(root, ".tengen2-dev", "inner");
	await seed(nested);
	const alias = join(root, "linked");
	await symlink(join(root, ".tengen2-dev"), alias, "junction");
	const linked = join(alias, "inner");
	config.projects.push({ path: nested, name: "nested" }, { path: linked, name: "alias" });
	vi.clearAllMocks();
	await service.initialize();
	expect((await service.listProjects()).map((entry) => entry.id)).toEqual([current]);
	expect(config.projects.map((entry) => entry.path)).not.toContain(legacy);
	for (const path of [legacy, nested, linked]) expect(accesses(path)).toEqual([]);
	expect(JSON.parse(await readFile(oldState, "utf8")).task.status).toBe("running");
	expect(JSON.parse(await readFile(validState, "utf8")).task.status).toBe("failed");
});

it("工作区本身为旧根时不枚举，直接按未注册路径打开也不能读取元数据", async () => {
	const { root, service } = await fixture();
	config.workspacePath = join(root, "Tengen2Data", "workspace");
	await seed(join(config.workspacePath, "Reports"));
	const other = join(root, "other");
	await seed(other);
	vi.clearAllMocks();
	await service.initialize();
	expect(accesses(config.workspacePath)).toEqual([]);
	await expect(service.getProject(other)).rejects.toMatchObject({ code: "BATCH_PROJECT_NOT_FOUND" });
	expect(accesses(other)).toEqual([]);
});

it("来源建项、追加及已登记重开均不跟随目录别名，合法任务可正常重开", async () => {
	const { root, input, service } = await fixture();
	const target = join(root, "TengenData");
	await mkdir(join(target, "docs"), { recursive: true });
	const alias = join(root, "alias");
	await symlink(target, alias, "junction");
	const unsafe = [join(target, "docs"), join(alias, "docs"), join(root, "missing"), "relative"];
	vi.clearAllMocks();
	await expect(service.createProject({ ...input, folders: unsafe })).rejects.toMatchObject({
		code: "BATCH_SOURCE_DIRECTORY_INVALID",
		details: { paths: unsafe },
	});
	await expect(service.createProject({ ...input, name: "TengenData" })).rejects.toThrow();
	const project = await service.createProject(input);
	await expect(service.updateProject(project.id, { newFolders: unsafe })).rejects.toMatchObject({
		code: "BATCH_SOURCE_DIRECTORY_INVALID",
		details: { paths: unsafe },
	});
	expect(accesses(target)).toEqual([]);
	expect(accesses(join(alias, "docs"))).toEqual([]);
	expect(accesses(join(config.workspacePath, "TengenData"))).toEqual([]);
	expect((await service.getProject(project.id)).tasks).toEqual(project.tasks);
	const moved = join(root, "moved");
	await rename(project.id, moved);
	await symlink(moved, project.id, "junction");
	await expect(service.getProject(project.id)).rejects.toMatchObject({ code: "BATCH_PROJECT_NOT_FOUND" });
});

it("一个项目的状态是硬链接时，不读取该状态也不能阻塞其余项目恢复", async () => {
	const { root, service } = await fixture();
	const bad = join(config.workspacePath, "Bad");
	const state = await seed(bad);
	await link(state, join(root, "state"));
	const valid = join(config.workspacePath, "Good");
	const current = await seed(valid);
	config.projects.push({ path: bad, name: "Bad" }, { path: valid, name: "Good" });
	vi.clearAllMocks();
	await service.initialize();
	expect((await service.listProjects()).map((entry) => entry.id)).toEqual([valid]);
	expect(vi.mocked(readFile).mock.calls.map(([path]) => path)).not.toContain(state);
	expect(JSON.parse(await readFile(current, "utf8")).task.status).toBe("failed");
});

it("任务来源在建项后被链接替换时，不申请宿主或清空已有产物", async () => {
	const { root, service, source, input } = await fixture();
	const project = await service.createProject(input);
	const task = project.tasks[0];
	const target = join(root, "TengenData");
	await rename(source, target);
	await symlink(target, source, "junction");
	const artifact = join(task.cwd, "kept.txt");
	await writeFile(artifact, "kept");
	for (const action of ["runTask", "retryTask"] as const)
		await expect(service[action](project.id, task.id)).rejects.toMatchObject({
			code: "BATCH_SOURCE_DIRECTORY_INVALID",
		});
	await expect(service.startProject(project.id)).rejects.toMatchObject({ code: "BATCH_SOURCE_DIRECTORY_INVALID" });
	expect(await readFile(artifact, "utf8")).toBe("kept");
});

it.each([undefined, "legacy.jsonl", "unknown.db"])("拒绝未知恢复路径 %s，不改变原任务身份和状态", async (name) => {
	const { service, input } = await fixture();
	const project = await service.createProject(input);
	const task = project.tasks[0];
	const sessionPath = name && join(project.id, name);
	await saveTaskState(project.id, task.id, {
		taskId: task.id,
		status: "paused",
		sessionId: task.id,
		sessionPath,
		lastModified: 1,
	});
	for (const action of ["resumeTask", "resumeTaskAfterFailure"] as const)
		await expect(service[action](project.id, task.id)).rejects.toMatchObject({ code: "BATCH_TASK_NOT_RESUMABLE" });
	await expect(service.startProject(project.id)).rejects.toMatchObject({ code: "BATCH_TASK_NOT_RESUMABLE" });
	await expect(service.deleteTask(project.id, task.id)).rejects.toMatchObject({
		code: "BATCH_PROJECT_SESSION_PROTECTED",
	});
	expect((await service.getProject(project.id)).tasks[0]).toMatchObject({
		status: "paused",
		sessionId: task.id,
		sessionPath,
	});
});

it("只验收本轮受管产物，执行期间工作目录被替换为旧根链接时不再枚举", async () => {
	const { service, root, input } = await fixture();
	const {
		tasks: [task],
	} = await service.createProject(input);
	await writeFile(join(task.cwd, "report.txt"), "report");
	const patterns = ["*.txt"];
	const created = new Set(["report.txt"]);
	await expect(verifyArtifacts(task.cwd, patterns, new Set())).resolves.toMatchObject({ ok: false });
	await expect(verifyArtifacts(task.cwd, patterns, created)).resolves.toMatchObject({ ok: true });
	const moved = join(root, "TengenData");
	await rename(task.cwd, moved);
	await symlink(moved, task.cwd, "junction");
	vi.clearAllMocks();
	await expect(verifyArtifacts(task.cwd, patterns, created)).resolves.toEqual({
		ok: false,
		missingPatterns: patterns,
	});
	expect(vi.mocked(readdir).mock.calls.map(([path]) => path)).not.toContain(task.cwd);
});

it("不读取硬链接元数据，任务状态已缓存后调换元数据目录也不回写", async () => {
	const { service, root, input } = await fixture();
	const project = await service.createProject(input);
	const task = project.tasks[0];
	await service.getProject(project.id);
	const metadata = join(project.id, ".pi-square");
	const meta = join(metadata, "meta.json");
	await link(meta, join(root, "copy"));
	vi.clearAllMocks();
	await expect(service.getProject(project.id)).rejects.toMatchObject({ code: "BATCH_PROJECT_NOT_FOUND" });
	expect(vi.mocked(readFile).mock.calls.map(([path]) => path)).not.toContain(meta);
	const moved = join(root, "Tengen2Data");
	await rename(metadata, moved);
	await symlink(moved, metadata, "junction");
	await expect(
		saveTaskState(project.id, task.id, {
			taskId: task.id,
			status: "running",
			sessionPath: join(project.id, "family.pi", "session.sqlite"),
			lastModified: 1,
		}),
	).rejects.toThrow();
	expect(await readdir(moved)).toEqual(expect.not.arrayContaining(["task-states.json"]));
});
