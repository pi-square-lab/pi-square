import { createHash } from "node:crypto";
import fs from "node:fs";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import * as catalog from "./plugin-catalog.js";
import { registerPluginProtocols } from "./plugin-protocol.js";

const protocols = vi.hoisted(() => new Map<string, (request: { url: string }) => Promise<Response>>());

const paths = vi.hoisted(() => {
	const root = process
		.getBuiltinModule("node:path")
		.join(import.meta.dirname, `.plugin-isolation-${crypto.randomUUID()}`);
	return { root, home: `${root}/.pi-square`, resources: `${root}/resources` };
});
vi.mock("@pi-square/action-rpc", () => ({ getPiSquareHomePath: () => paths.home }));
vi.mock("electron", () => ({
	protocol: {
		handle: (name: string, handler: (request: { url: string }) => Promise<Response>) => protocols.set(name, handler),
	},
	app: { isPackaged: true, getAppPath: () => paths.resources },
	webContents: { getAllWebContents: () => [] },
}));
vi.mock("../abilities/ability-ledger.js", () => ({ recordAbilityInstall: vi.fn(), removeAbilityLedgerEntry: vi.fn() }));
vi.mock("../credentials/desktop-credential-vault.js", () => ({ getDesktopCredentialVault: () => ({}) }));
vi.mock("../logger.js", () => ({
	getAppLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const original = Object.getOwnPropertyDescriptor(process, "resourcesPath");
const system = join(paths.resources, "system-plugins");
const index = join(paths.resources, "system-plugins.index.json");
const legacy = join(paths.root, ".tengen2", "plugins");
const manifest = JSON.stringify({
	id: "image-gen",
	name: "Bundled",
	version: "1.0.0",
	pluginApiVersion: "^2.0.0",
	entry: "dist/mf-manifest.json",
	moduleFederation: { remoteName: "image_gen", expose: "./plugin" },
	permissions: ["agent.tools.register", "agent.toolHandler.execute"],
});
const files = { "plugin.json": manifest, "dist/mf-manifest.json": "{}", "dist/chunk.js": "export default 1" };
const expected = Object.fromEntries(
	Object.entries(files).map(([path, data]) => [path, createHash("sha256").update(data).digest("hex")]),
);
async function stage(root: string) {
	await mkdir(join(root, "dist"), { recursive: true });
	for (const [name, contents] of Object.entries(files)) await writeFile(join(root, name), contents);
}
beforeAll(async () => {
	Object.defineProperty(process, "resourcesPath", { configurable: true, value: paths.resources });
	await stage(join(system, "image-gen"));
	await stage(join(system, "not-selected"));
	await stage(join(legacy, "image-gen"));
	await mkdir(paths.home, { recursive: true });
	await symlink(legacy, join(paths.home, "plugins"), "junction");
	await writeFile(
		join(paths.home, "plugins-manifest.json"),
		JSON.stringify({
			"image-gen": {
				id: "image-gen",
				name: "Spoof",
				source: "system",
				trustLevel: "official",
				enabled: true,
				grantedPermissions: ["agent.command.run"],
				rootPath: join(legacy, "image-gen"),
			},
			foreign: {
				id: "foreign",
				name: "Foreign",
				source: "system",
				enabled: true,
				permissions: [],
				grantedPermissions: [],
			},
		}),
	);
	await writeFile(index, JSON.stringify({ product: "pi-square", version: 1, plugins: { "image-gen": expected } }));
});
afterAll(async () => {
	if (original) Object.defineProperty(process, "resourcesPath", original);
	else Reflect.deleteProperty(process, "resourcesPath");
	await rm(paths.root, { recursive: true, force: true });
});

it("仅按随包索引发现，拒绝用户伪装的系统插件；用户注册表、旧目录和未入选目录均零探测", () => {
	const probes = [
		vi.spyOn(fs, "existsSync"),
		vi.spyOn(fs, "readFileSync"),
		vi.spyOn(fs, "readdirSync"),
		vi.spyOn(fs, "statSync"),
		vi.spyOn(fs, "lstatSync"),
		vi.spyOn(fs, "writeFileSync"),
	];
	syncBuiltinESMExports();
	try {
		catalog.discoverSystemPlugins(true);
		const visible = catalog.listPlugins();
		const forbidden = [join(paths.home, "plugins"), join(paths.root, ".tengen"), join(system, "not-selected")];
		expect(visible).toMatchObject([{ id: "image-gen", name: "Bundled", rootPath: join(system, "image-gen") }]);
		expect(visible[0].grantedPermissions).not.toContain("agent.command.run");
		for (const id of ["foreign", "not-selected"]) {
			expect(() => catalog.pluginAgentContributionService.beginLoad(id, "load")).toThrow();
			expect(() => catalog.resolvePluginFilePath(id, "dist/chunk.js")).toThrow();
			expect(() => catalog.reloadPlugin(id)).toThrow();
		}
		const visits = probes
			.flatMap((spy) => spy.mock.calls.map(([path]) => String(path)))
			.filter((path) => forbidden.some((root) => path.startsWith(root)));
		expect(visits).toEqual([]);
	} finally {
		vi.restoreAllMocks();
		syncBuiltinESMExports();
	}
});

it("同名入口被替换或变成指向旧目录的链接，不交付脚本或允许重新激活", async () => {
	const dir = join(system, "image-gen");
	const chunk = join(dir, "dist/chunk.js");
	catalog.discoverSystemPlugins(true);
	expect(await readFile(catalog.resolvePluginFilePath("image-gen", "dist/chunk.js"), "utf8")).toBe(
		files["dist/chunk.js"],
	);
	registerPluginProtocols();
	const handle = protocols.get("pi-square-plugin")!;
	const asset = () => handle({ url: "pi-square-plugin://image-gen/dist/chunk.js?v=1" });
	const response = await asset();
	expect(response.status).toBe(200);
	expect(response.headers.get("cache-control")).toBe("no-store");
	expect(await response.text()).toBe(files["dist/chunk.js"]);
	for (const path of ["not-selected/dist/chunk.js", "image-gen/dist/%2e%2e%2fprivate", "image-gen/missing.js"])
		expect((await handle({ url: `pi-square-plugin://${path}` })).status).toBe(404);
	catalog.setPluginEnabled("image-gen", false);
	expect((await asset()).status).toBe(404);
	catalog.setPluginEnabled("image-gen", true);
	await writeFile(chunk, "export default 2");
	expect((await asset()).status).toBe(404);
	expect(() => catalog.resolvePluginFilePath("image-gen", "dist/chunk.js")).toThrow();
	expect(catalog.discoverSystemPlugins(true)).toEqual([]);
	expect(() => catalog.pluginAgentContributionService.beginLoad("image-gen", "spoof")).toThrow();
	await rm(dir, { recursive: true });
	await symlink(join(legacy, "image-gen"), dir, "junction");
	expect(catalog.discoverSystemPlugins(true)).toEqual([]);
	expect(() => catalog.resolvePluginFilePath("image-gen", "dist/chunk.js")).toThrow();
});
