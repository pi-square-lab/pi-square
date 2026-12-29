import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	Disposable,
	PluginCommandApi,
	PluginCommandSpawnExit,
	PluginCommandSpawnHandle,
	PluginContext,
} from "@pi-square-lab/plugin-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { engineFilesHash } from "../src/engine/engine-files";
import { engineReady, waitForSpawnExit } from "../src/engine/engine-manager";
import { ENGINE_VERSION } from "../src/engine/engine-version";

const temporaryDirectories: string[] = [];

afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

function pluginContext(home: string): PluginContext {
	const run: PluginCommandApi["run"] = async (file, args = [], options) => {
		if (file !== "node") throw new Error(`Unexpected command: ${file}`);
		const result = spawnSync(process.execPath, args, {
			encoding: "utf8",
			env: { ...process.env, ...options?.env, HOME: home, USERPROFILE: home },
		});
		if (result.error) throw result.error;
		return { stdout: result.stdout, stderr: result.stderr, exitCode: result.status };
	};
	return { command: { run } } as unknown as PluginContext;
}

async function temporaryHome(): Promise<string> {
	const home = await mkdtemp(join(tmpdir(), "vetd-engine-home-"));
	temporaryDirectories.push(home);
	return home;
}

describe("design engine data isolation", () => {
	it.each([false, true])("不从旧引擎目录继承或合并版本（已有引擎：%s）", async (installed) => {
		vi.resetModules();
		const { engineRootDir, materializeEngineForTest } = await import("../src/engine/engine-manager");
		const home = await temporaryHome();
		const ctx = pluginContext(home);
		const oldBase = join(home, ".pi-square", "design-engine");
		const oldRoot = join(oldBase, ENGINE_VERSION);
		const target = join(home, ".pi-square", "plugin-data", "pi-square-ui-design", "design-engine");
		await mkdir(join(oldRoot, "node_modules", "vite"), { recursive: true });
		await writeFile(join(oldRoot, "node_modules", "vite", "package.json"), "{}");
		await writeFile(join(oldRoot, ".files-hash"), engineFilesHash());
		await mkdir(join(oldBase, "0.2.0"));
		await writeFile(join(oldBase, "0.2.0", "marker.txt"), "legacy");
		if (installed) {
			await mkdir(join(target, ENGINE_VERSION), { recursive: true });
			await writeFile(join(target, ENGINE_VERSION, "marker.txt"), "existing");
		}

		const root = await engineRootDir(ctx, home);
		expect(join(root)).toBe(join(target, ENGINE_VERSION));
		await expect(engineReady(ctx, root, home)).resolves.toBe(false);
		await expect(readFile(join(target, "0.2.0", "marker.txt"))).rejects.toMatchObject({ code: "ENOENT" });
		if (installed) await expect(readFile(join(root, "marker.txt"), "utf8")).resolves.toBe("existing");
		await materializeEngineForTest(ctx, root, home);
		await expect(readFile(join(root, ".files-hash"), "utf8")).resolves.toBe(engineFilesHash());
		await expect(readFile(join(oldBase, "0.2.0", "marker.txt"), "utf8")).resolves.toBe("legacy");
		await expect(readFile(join(oldRoot, ".files-hash"), "utf8")).resolves.toBe(engineFilesHash());
	});

	it("checks readiness without the project filesystem capability", async () => {
		const home = await temporaryHome();
		const engineRoot = join(home, ".pi-square", "plugin-data", "pi-square-ui-design", "design-engine", "0.3.0");
		await mkdir(join(engineRoot, "node_modules", "vite"), { recursive: true });
		await writeFile(join(engineRoot, ".files-hash"), engineFilesHash());
		await writeFile(join(engineRoot, "node_modules", "vite", "package.json"), "{}");

		await expect(engineReady(pluginContext(home), engineRoot, engineRoot)).resolves.toBe(true);
		await rm(join(engineRoot, "node_modules", "vite", "package.json"));
		await expect(engineReady(pluginContext(home), engineRoot, engineRoot)).resolves.toBe(false);
	});
});

describe("design engine process exit signal", () => {
	it("resolves from the host exit event", async () => {
		let listener: ((exit: PluginCommandSpawnExit) => void) | null = null;
		const handle = {
			status: async () => ({ running: true, pid: 1, recentOutput: "" }),
			onExit: (next: (exit: PluginCommandSpawnExit) => void): Disposable => {
				listener = next;
				return { dispose: () => undefined };
			},
		} as unknown as PluginCommandSpawnHandle;

		const exited = waitForSpawnExit(handle);
		const exit = { exitCode: 1, signal: null };
		if (!listener) throw new Error("exit listener was not registered");
		(listener as (value: PluginCommandSpawnExit) => void)(exit);
		await expect(exited).resolves.toEqual(exit);
	});

	it("replays an exit already visible through status", async () => {
		const exit = { exitCode: 1, signal: null };
		let disposed = false;
		const handle = {
			status: async () => ({ running: false, pid: 1, exit, recentOutput: "failed" }),
			onExit: (): Disposable => ({ dispose: () => (disposed = true) }),
		} as unknown as PluginCommandSpawnHandle;

		await expect(waitForSpawnExit(handle)).resolves.toEqual(exit);
		expect(disposed).toBe(true);
	});
});
