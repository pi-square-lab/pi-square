import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import AdmZip from "adm-zip";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { handleExport, handleImport, readProjectMeta } from "./project-archive.js";

const host = vi.hoisted(() => ({
	zip: "",
	config: { workspacePath: "", projects: [] as { path: string; name: string }[], archivedProjects: [] },
	allowed: [] as string[],
}));
vi.mock("electron", () => ({
	dialog: {
		showSaveDialog: async () => ({ canceled: false, filePath: host.zip }),
		showOpenDialog: async () => ({ canceled: false, filePaths: [host.zip] }),
	},
}));
vi.mock("../config/desktop-config-store.js", () => ({
	readDesktopConfig: async () => host.config,
	updateDesktopConfig: async (update: (config: typeof host.config) => typeof host.config) => {
		host.config = update(host.config);
	},
}));
vi.mock("../filesystem/filesystem-service.js", () => ({
	allowProjectRoot: (path: string) => host.allowed.push(path),
}));
vi.mock("../logger.js", () => ({ getAppLogger: () => ({ info() {}, warn() {} }) }));
vi.mock("../i18n/index.js", () => ({ mainT: (key: string) => key }));

let project: string;
beforeEach(() => {
	const root = fs.mkdtempSync(join(import.meta.dirname, ".archive-"));
	onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
	project = join(root, "sample");
	host.zip = join(root, "export.zip");
	host.config = { workspacePath: join(root, "target"), projects: [], archivedProjects: [] };
	fs.mkdirSync(host.config.workspacePath);
	host.allowed.length = 0;
});

function file(name: string, content: string) {
	const path = join(project, name);
	fs.mkdirSync(dirname(path), { recursive: true });
	fs.writeFileSync(path, content);
}

function trackVisits(root: string) {
	const probes = [
		vi.spyOn(fs, "existsSync"),
		vi.spyOn(fs, "readdirSync"),
		vi.spyOn(fs, "readFileSync"),
		vi.spyOn(fs, "openSync"),
		vi.spyOn(fs, "lstatSync"),
		vi.spyOn(fs.promises, "lstat"),
	];
	syncBuiltinESMExports();
	onTestFinished(() => {
		vi.restoreAllMocks();
		syncBuiltinESMExports();
	});
	return () => probes.flatMap((spy) => spy.mock.calls.map(([path]) => String(path))).filter((p) => p.startsWith(root));
}

it.each([".tengen", "nested/.TENGEN2", "nested/.tengen-dev"])("导出在进入 %s 之前拒绝，不读取旧根", async (name) => {
	file(`${name}/sessions/old.jsonl`, "private");
	fs.writeFileSync(host.zip, "original");
	const visits = trackVisits(join(project, name));
	const result = await handleExport(project).catch((error: unknown) => error);
	expect(visits()).toEqual([]);
	expect(result).toMatchObject({ code: "unsupported-type" });
	expect(fs.readFileSync(host.zip, "utf8")).toBe("original");
});

it("直接选择旧根中的项目也不探测元数据", async () => {
	file(".tengen/project/.pi-square/meta.json", '{"type":"batch"}');
	const root = join(project, ".tengen");
	const visits = trackVisits(root);
	const selected = join(root, "project");
	const meta = await readProjectMeta(selected);
	const result = await handleExport(selected).catch((error: unknown) => error);
	expect(visits()).toEqual([]);
	expect(meta).toBeNull();
	expect(result).toMatchObject({ code: "unsupported-type" });
});

it("不能直接选择会话子目录作为普通项目，也不打开旧文件", async () => {
	file(".pi-square/sessions/.subagents/child.jsonl", "child");
	const root = join(project, ".pi-square", "sessions", ".subagents");
	const visits = trackVisits(root);
	await expect(handleExport(root)).rejects.toMatchObject({ code: "unsupported-type" });
	expect(visits()).toEqual([]);
	expect(fs.existsSync(host.zip)).toBe(false);
});

it("不将只有会话 ID 的批次视为未绑定", async () => {
	file(".pi-square/task-states.json", JSON.stringify({ task: { sessionId: "stale" } }));
	await expect(handleExport(project)).rejects.toMatchObject({ code: "unsupported-type" });
	expect(fs.existsSync(host.zip)).toBe(false);
});

it("项目元数据目录指向旧根时，不通过链接读取类型", async () => {
	file(".tengen/meta.json", '{"type":"batch"}');
	fs.symlinkSync(join(project, ".tengen"), join(project, ".pi-square"), "junction");
	const visits = trackVisits(join(project, ".pi-square", "meta.json"));
	const meta = await readProjectMeta(project);
	expect(visits()).toEqual([]);
	expect(meta).toBeNull();
});

it.each([
	["sample", ".tengen/sessions/user.jsonl"],
	["sample", "nested/.tengen2/index"],
	["sample", ".PI-SQUARE/sessions/.subagents/child.jsonl"],
	["sample", ".pi-square/sessions/old.jsonl"],
	["sample", ".pi-square/task-states.json"],
	[".tengen", "data.jsonl"],
	[".pi-square", "sessions/user.jsonl"],
	["../outside", "data.jsonl"],
])("异常归档 %s / %s 在写入及登记前被拒绝", async (name, entry) => {
	const zip = new AdmZip();
	const manifest = { format: "pi-square-project-export", version: 1, type: "batch", name, rootDir: "sample" };
	zip.addFile("_pi-square-export.json", Buffer.from(JSON.stringify(manifest)));
	zip.addFile("sample/normal.txt", Buffer.from("ordinary"));
	zip.addFile(`sample/${entry}`, Buffer.from(JSON.stringify({ a: { sessionPath: "old.jsonl" } })));
	zip.writeZip(host.zip);
	await expect(handleImport()).rejects.toMatchObject({ code: "unsupported-zip" });
	expect(fs.readdirSync(host.config.workspacePath)).toEqual([]);
	expect(fs.existsSync(join(host.config.workspacePath, "..", "outside"))).toBe(false);
	expect(host.allowed).toEqual([]);
	expect(host.config.projects).toEqual([]);
});

it("普通项目的 JSONL、应用数据库和未绑定任务状态原样往返", async () => {
	const old = join(host.config.workspacePath, ".tengen");
	fs.mkdirSync(old);
	const items = [{ sourcePath: old }, { sourcePath: project }];
	const visits = trackVisits(old);
	const files = {
		".pi-square/meta.json": JSON.stringify({ type: "batch", items }),
		"data/Cargo.lock": "application dependency",
		".pi-square/task-states.json": JSON.stringify({ a: { status: "pending", error: project } }),
		"data/events.jsonl": `${JSON.stringify({ cwd: project })}\n`,
		"data/session.sqlite": "ordinary",
	};
	for (const [name, content] of Object.entries(files)) file(name, content);
	fs.mkdirSync(join(project, ".pi-square", "sessions"));
	await expect(handleExport(project)).resolves.toEqual({ saved: true, zipPath: host.zip });
	const target = join(host.config.workspacePath, "sample");
	await expect(handleImport()).resolves.toMatchObject({ path: target, type: "batch", missingSources: [old] });
	expect(visits()).toEqual([]);
	for (const [name, content] of Object.entries(files))
		expect(fs.readFileSync(join(target, name), "utf8")).toBe(content);
	expect(host.allowed).toEqual([target]);
	expect(host.config.projects).toEqual([{ path: target, name: "sample" }]);
});
