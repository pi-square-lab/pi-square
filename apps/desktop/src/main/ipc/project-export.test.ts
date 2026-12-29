import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import AdmZip from "adm-zip";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PROJECT_EXPORT_CHANNELS, registerProjectExportIpc } from "./project-export.js";

const host = vi.hoisted(() => ({
	handlers: new Map<string, (...args: unknown[]) => unknown>(),
	zip: "",
	config: { workspacePath: "", projects: [] as { path: string; name: string }[], archivedProjects: [] },
	allowed: [] as string[],
}));
vi.mock("electron", () => ({
	ipcMain: {
		handle: (channel: string, fn: (...args: unknown[]) => unknown) => host.handlers.set(channel, fn),
		removeHandler: (channel: string) => host.handlers.delete(channel),
	},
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

let home: string;
let project: string;
let unregister: () => void;
beforeEach(async () => {
	home = await mkdtemp(join(import.meta.dirname, ".archive-"));
	project = join(home, "sample");
	host.zip = join(home, "sample.piSquare.zip");
	host.config = { workspacePath: join(home, "target"), projects: [], archivedProjects: [] };
	host.allowed.length = 0;
	await mkdir(host.config.workspacePath);
	unregister = registerProjectExportIpc();
});
afterEach(async () => {
	unregister();
	await rm(home, { recursive: true, force: true });
});
const save = () => host.handlers.get(PROJECT_EXPORT_CHANNELS.EXPORT)!({}, project);
const load = () => host.handlers.get(PROJECT_EXPORT_CHANNELS.IMPORT)!({});
async function file(name: string, content: string) {
	const path = join(project, name);
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, content);
}
const family = `${"a".repeat(64)}.pi`;
const cases = [
	[`custom/records/${family}/session.sqlite`, "separate"],
	[`.pi-square/other/.offline-${"b".repeat(64)}.retired-copy/source.sqlite`, "scratch"],
	[`records/.session-admission-${"d".repeat(64)}/id`, "reserved"],
	["project/store/physical-operations.identity", "identity"],
	["project/store/physical-operations/receipts.sqlite", "receipts"],
	[`.pi-square/sessions/${family}/session.sqlite`, "db"],
	[`.pi-square/sessions/task/${family}/session.sqlite-wal`, "wal"],
	[".pi-square/sessions/.session-admission-key", "pending"],
	[".pi-square/sessions/task/.creating-key/reserved.json", "reserved"],
	[".pi-square/sessions/.offline-key/source.sqlite", "snapshot"],
	[".pi-square/sessions/.subagents/task/owner.pi/session.sqlite", "nested"],
	[".pi-square/task-states.json", "{"],
	[".pi-square/task-states.json", JSON.stringify({ task: { sessionPath: 12 } })],
	[
		".pi-square/task-states.json",
		JSON.stringify({ task: { sessionPath: `$PI_SQUARE_HOME/project/.pi-square/sessions/${family}/session.sqlite` } }),
	],
] as const;

it.each(cases)("普通项目导出不会打包受管内容 %s 或替换原 ZIP", async (name, content) => {
	await file(name, content);
	if (name.endsWith("/session.sqlite")) await file(`${dirname(name)}/writer.lock`, "");
	await writeFile(host.zip, "previous");
	const result = await save();
	expect(result).toEqual({ error: { code: "unsupported-type", message: "projectArchive.exportUnavailable" } });
	expect(await readFile(host.zip, "utf8")).toBe("previous");
	expect(await readFile(join(project, name), "utf8")).toBe(content);
});

it.each(cases)("旧版 ZIP 中含受管内容 %s 时不解包、不改写绑定、不登记项目", async (name, content) => {
	const zip = new AdmZip();
	zip.addFile(
		"_pi-square-export.json",
		Buffer.from(
			JSON.stringify({
				format: "pi-square-project-export",
				version: 1,
				type: "batch",
				name: "sample",
				rootDir: "sample",
				originalPath: project,
			}),
		),
	);
	zip.addFile("sample/readme.txt", Buffer.from("ordinary"));
	zip.addFile(`sample/${name}`, Buffer.from(content));
	zip.writeZip(host.zip);
	expect(await load()).toEqual({ error: { code: "unsupported-zip", message: "projectArchive.importUnavailable" } });
	expect(await readdir(host.config.workspacePath)).toEqual([]);
	expect(host.allowed).toEqual([]);
	expect(host.config.projects).toEqual([]);
});

it("批次首次回执前仅有任务目录时不能生成看似可恢复的空归档", async () => {
	await mkdir(join(project, ".pi-square", "sessions", "task"), { recursive: true });
	expect(await save()).toMatchObject({ error: { code: "unsupported-type" } });
	expect(existsSync(host.zip)).toBe(false);
});

it("普通批次仍可导出再导入，重写 JSONL 与状态路径，保留子会话和项目自有数据库", async () => {
	const session = ".pi-square/sessions/a.conversation.jsonl";
	await file(".pi-square/meta.json", JSON.stringify({ type: "batch", items: [] }));
	await file(".pi-square/task-states.json", JSON.stringify({ a: { sessionPath: join(project, session) } }));
	await file(session, JSON.stringify({ recordType: "conversation.header", cwd: project }));
	await file(`${session}.owner.lock`, "transient");
	await file(".pi-square/sessions/.subagents/a/child.jsonl", "child");
	await file("data/session.sqlite", "app data");
	expect(await save()).toMatchObject({ saved: true });
	const target = join(host.config.workspacePath, "sample");
	expect(await load()).toMatchObject({ path: target, type: "batch" });
	expect(host.allowed).toEqual([target]);
	expect(host.config.projects).toEqual([{ path: target, name: "sample" }]);
	expect(JSON.parse(await readFile(join(target, session), "utf8"))).toMatchObject({ cwd: target });
	expect(JSON.parse(await readFile(join(target, ".pi-square/task-states.json"), "utf8"))).toEqual({
		a: { sessionPath: join(target, session) },
	});
	expect(existsSync(join(target, `${session}.owner.lock`))).toBe(false);
	expect(await readFile(join(target, ".pi-square/sessions/.subagents/a/child.jsonl"), "utf8")).toBe("child");
	expect(await readFile(join(target, "data/session.sqlite"), "utf8")).toBe("app data");
});
