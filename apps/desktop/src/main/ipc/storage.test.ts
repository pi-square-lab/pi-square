import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { writePiSquareBootstrapPointer } from "@pi-square/action-rpc";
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
	vi.stubEnv("PI_SQUARE_HOME", undefined);
	vi.stubEnv("PI_SQUARE_CONFIG_DIR", undefined);
	vi.stubEnv("PI_SQUARE_BOOTSTRAP_CONFIG_DIR", join(root, "bootstrap"));
	const home = join(root, "home");
	await mkdir(home);
	writePiSquareBootstrapPointer({ piSquareHome: home });
	host.paths = { exe: join(root, "app", "pi-square.exe"), userData: join(home, "electron-user-data") };
	host.lifecycle.length = 0;
	target = join(root, "target");
	unregister = registerStorageIpc();
});
afterEach(async () => {
	unregister();
	vi.unstubAllEnvs();
	await rm(root, { recursive: true, force: true });
});

it("仅提供当前产品的存储概览，不注册跨根迁移、删除及重启操作", async () => {
	await mkdir(target);
	await writeFile(join(target, "desktop-config.json"), "{}");
	const overview = await host.handlers.get("pi-square:storage:get-location-overview")!({}, undefined);
	expect(overview).toMatchObject({ piSquareHome: join(root, "home") });
	expect(overview).not.toHaveProperty("legacyCleanupItems");
	for (const name of [
		"preflight-migration",
		"start-migration",
		"clean-legacy-item",
		"dismiss-legacy-item",
		"dismiss-migration-report",
	]) {
		expect(host.handlers.has(`pi-square:storage:${name}`)).toBe(false);
	}
	expect(host.lifecycle).toEqual([]);
});
