import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readPendingHomeMigration, writeTengenBootstrapPointer } from "@tengen/action-rpc";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerStorageIpc } from "./storage.js";

const host = vi.hoisted(() => ({
	handlers: new Map<string, (event: unknown, payload: unknown) => Promise<unknown>>(),
	paths: { exe: "", userData: "" },
	lifecycle: [] as string[],
}));
vi.mock("electron", () => ({
	ipcMain: {
		handle: (key: string, fn: (event: unknown, payload: unknown) => Promise<unknown>) => host.handlers.set(key, fn),
		removeHandler: (key: string) => host.handlers.delete(key),
	},
	app: {
		isPackaged: true,
		getPath: (key: keyof typeof host.paths) => host.paths[key],
		relaunch: () => host.lifecycle.push("relaunch"),
		exit: () => host.lifecycle.push("exit"),
	},
}));
vi.mock("../quit-cleanup.js", () => ({ runQuitCleanup: async () => host.lifecycle.push("quit") }));
vi.mock("../storage/host.js", () => ({
	getDesktopStorageService: () => {
		throw new Error("Unexpected storage scan");
	},
}));

let root: string;
let target: string;
let unregister: () => void;
beforeEach(async () => {
	root = await mkdtemp(join(import.meta.dirname, ".migration-"));
	vi.stubEnv("TENGEN_HOME", undefined);
	vi.stubEnv("TENGEN_CONFIG_DIR", undefined);
	vi.stubEnv("TENGEN_BOOTSTRAP_CONFIG_DIR", join(root, "bootstrap"));
	const home = join(root, "home");
	await mkdir(home);
	writeTengenBootstrapPointer({ tengenHome: home });
	host.paths = { exe: join(root, "app", "Tengen.exe"), userData: join(root, "legacy") };
	host.lifecycle.length = 0;
	target = join(root, "target");
	unregister = registerStorageIpc();
});
afterEach(async () => {
	unregister();
	vi.unstubAllEnvs();
	await rm(root, { recursive: true, force: true });
});

const check = () => host.handlers.get("tengen:storage:preflight-migration")!({}, target);
const start = () =>
	host.handlers.get("tengen:storage:start-migration")!({}, { targetPath: target, mode: "copy-and-switch" });

it("预检与确认都检查实际要合并的旧 userData，不能先安排重启", async () => {
	await expect(check()).resolves.toMatchObject({ ok: true });
	await mkdir(join(host.paths.userData, "physical-operations"), { recursive: true });
	expect.soft(await check()).toMatchObject({ ok: false, reason: "managed-storage" });
	await expect(start()).rejects.toThrow("managed-storage");
	expect(readPendingHomeMigration()).toBeNull();
	expect(host.lifecycle).toEqual([]);
});

it("确认前目标变为已有目录，不把复制改为直接切换或安排覆盖", async () => {
	await expect(check()).resolves.toMatchObject({ ok: true, hasExistingTengenData: false });
	await mkdir(target);
	await writeFile(join(target, "desktop-config.json"), "{}");
	await expect(start()).rejects.toThrow();
	expect(readPendingHomeMigration()).toBeNull();
	expect(host.lifecycle).toEqual([]);
});

it("普通复制仍以预检目录生成唯一计划，并按顺序请求重启", async () => {
	await expect(check()).resolves.toMatchObject({ ok: true });
	await start();
	expect(readPendingHomeMigration()).toMatchObject({
		fromHome: join(root, "home"),
		toHome: target,
		mode: "copy-and-switch",
		legacyUserDataDir: host.paths.userData,
	});
	expect(host.lifecycle).toEqual(["quit", "relaunch", "exit"]);
});
