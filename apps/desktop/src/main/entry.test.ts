import type * as FileSystem from "node:fs";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const legacyAccesses = vi.hoisted(() => [] as string[]);
vi.mock("node:fs", async (importOriginal) => {
	const fs = await importOriginal<typeof FileSystem>();
	const observed = { ...fs };
	for (const key of ["existsSync", "readFileSync", "readdirSync", "cpSync", "mkdirSync", "writeFileSync"] as const) {
		Object.defineProperty(observed, key, {
			value: (...args: unknown[]) => {
				if (String(args[0]).includes("legacy-user-data")) legacyAccesses.push(key);
				return Reflect.apply(fs[key], fs, args);
			},
		});
	}
	return observed;
});

const state = {
	appReady: false,
	exitCodes: [] as number[],
	setPathCalls: [] as Array<{ name: string; path: string; beforeReady: boolean }>,
	registeredSchemesCalls: [] as Array<{ schemes: unknown[]; beforeReady: boolean }>,
	commandLineSwitches: [] as Array<{ name: string; value?: string; beforeReady: boolean }>,
	switches: new Map<string, string>(),
	mainImported: false,
	coldMigrationRan: false,
	pendingMigration: null as unknown,
	piSquareHome: "",
	isPackaged: false,
	legacyUserDataDir: "",
};

function resetState(root: string): void {
	state.appReady = false;
	state.exitCodes = [];
	state.setPathCalls = [];
	state.registeredSchemesCalls = [];
	state.commandLineSwitches = [];
	state.switches.clear();
	state.mainImported = false;
	state.coldMigrationRan = false;
	state.pendingMigration = null;
	state.piSquareHome = join(root, ".pi-square");
	state.isPackaged = false;
	state.legacyUserDataDir = join(root, "legacy-user-data");
	mkdirSync(state.piSquareHome, { recursive: true });
	mkdirSync(state.legacyUserDataDir, { recursive: true });
}

vi.mock("electron", () => ({
	app: {
		name: "Electron",
		setAppUserModelId() {},
		get isPackaged() {
			return state.isPackaged;
		},
		getPath(name: string) {
			if (name === "userData") return state.legacyUserDataDir;
			return state.legacyUserDataDir;
		},
		setPath(name: string, value: string) {
			state.setPathCalls.push({ name, path: value, beforeReady: !state.appReady });
		},
		exit(code = 0) {
			state.exitCodes.push(code);
		},
		commandLine: {
			appendSwitch(name: string, value?: string) {
				state.switches.set(name, value ?? "");
				state.commandLineSwitches.push({ name, value, beforeReady: !state.appReady });
			},
			hasSwitch(name: string) {
				return state.switches.has(name);
			},
			getSwitchValue(name: string) {
				return state.switches.get(name) ?? "";
			},
		},
	},
	protocol: {
		registerSchemesAsPrivileged(schemes: unknown[]) {
			if (state.appReady) {
				throw new Error("protocol.registerSchemesAsPrivileged should be called before app is ready");
			}
			state.registeredSchemesCalls.push({ schemes, beforeReady: true });
		},
	},
}));

vi.mock("@pi-square/action-rpc", () => ({
	PI_SQUARE_HOME_ENV: "PI_SQUARE_HOME",
	BOOTSTRAP_PROTECTED_FILES: ["home-pointer.json", "pending-migration.json"],
	getPiSquareHomePath: () => {
		// Simulate Electron emitting app `ready` as soon as entry.ts yields at its first await.
		queueMicrotask(() => {
			state.appReady = true;
		});
		return state.piSquareHome;
	},
	readPendingHomeMigration: () => state.pendingMigration,
	readPiSquareBootstrapPointer: () => null,
	writePiSquareBootstrapPointer: () => undefined,
}));

vi.mock("./bootstrap/cold-migration-runner.js", () => ({
	runPendingColdMigrationIfNeeded: async () => {
		if (!state.pendingMigration) return false;
		state.coldMigrationRan = true;
		return true;
	},
	runPendingColdMigration: async () => {
		state.coldMigrationRan = true;
	},
}));

describe("desktop main entry pre-ready bootstrap order", () => {
	let tempRoot: string;
	const originalEnvHome = process.env.PI_SQUARE_HOME;

	beforeEach(() => {
		vi.resetModules();
		tempRoot = mkdtempSync(join(tmpdir(), "pi-square-entry-test-"));
		resetState(tempRoot);
		vi.doMock("./main.js", async () => {
			state.appReady = true;
			const { protocol } = await import("electron");
			const { registerDesktopPrivilegedSchemes } = await import("./bootstrap/privileged-schemes.js");
			registerDesktopPrivilegedSchemes(protocol);
			state.mainImported = true;
			return {};
		});
	});

	afterEach(() => {
		if (originalEnvHome === undefined) delete process.env.PI_SQUARE_HOME;
		else process.env.PI_SQUARE_HOME = originalEnvHome;
		rmSync(tempRoot, { recursive: true, force: true });
	});

	it("never probes or migrates a prior profile and clears prior environment before loading business modules", async () => {
		writeFileSync(join(state.legacyUserDataDir, "Preferences"), "synthetic");
		vi.stubEnv("TENGEN_BOOTSTRAP_CONFIG_DIR", state.legacyUserDataDir);
		vi.stubEnv("TENGEN_HOME", state.legacyUserDataDir);
		legacyAccesses.length = 0;
		try {
			await import("./entry.js");
			await vi.waitFor(() => expect(state.mainImported).toBe(true));
			expect(legacyAccesses).toEqual([]);
			expect(process.env.TENGEN_BOOTSTRAP_CONFIG_DIR).toBeUndefined();
			expect(process.env.TENGEN_HOME).toBeUndefined();
			expect(process.env.PI_SQUARE_HOME).toBe(originalEnvHome);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("registers privileged schemes, redirects userData, and sets switches synchronously before app becomes ready", async () => {
		writeFileSync(join(state.piSquareHome, "desktop-app-marker.txt"), "ok", "utf8");

		await import("./entry.js");
		// Wait for the floating bootstrap promise in entry.ts to settle.
		await vi.waitFor(() => expect(state.mainImported).toBe(true));

		expect(state.exitCodes).toEqual([]);
		expect(state.mainImported).toBe(true);
		expect(state.registeredSchemesCalls).toHaveLength(1);
		expect(state.registeredSchemesCalls[0]?.beforeReady).toBe(true);
		expect(state.setPathCalls).toEqual([
			{
				name: "userData",
				path: join(state.piSquareHome, "electron-user-data"),
				beforeReady: true,
			},
			{
				name: "sessionData",
				path: join(state.piSquareHome, "electron-user-data"),
				beforeReady: true,
			},
		]);
		expect(state.commandLineSwitches.some((s) => s.name === "js-flags" && s.beforeReady)).toBe(true);
		expect(state.commandLineSwitches.some((s) => s.name === "disable-quic" && s.beforeReady)).toBe(true);
	});

	it.each([
		[{ modelHttp3: true }, true],
		[{ chromiumHttp3: true }, true],
		[{ modelHttp3: true, chromiumHttp3: false }, false],
		[{ modelHttp3: true, chromiumHttp3: "invalid" }, false],
	] as const)("reads the real desktop preference %j before ready", async (config, enabled) => {
		writeFileSync(join(state.piSquareHome, "desktop-config.json"), JSON.stringify(config));
		await import("./entry.js");
		await vi.waitFor(() => expect(state.mainImported).toBe(true));
		expect(state.switches.has("disable-quic")).toBe(!enabled);
	});

	it("disables QUIC for the RPC process regardless of browser preference", async () => {
		writeFileSync(join(state.piSquareHome, "desktop-config.json"), JSON.stringify({ chromiumHttp3: true }));
		const argv = process.argv;
		try {
			process.argv = [...argv, "--agent-rpc"];
			await import("./entry.js");
			await vi.waitFor(() => expect(state.mainImported).toBe(true));
			expect(state.setPathCalls.map(({ path }) => path)).toEqual(
				Array(2).fill(join(state.piSquareHome, `pi-square-agent-rpc-${process.pid}`)),
			);
			expect(state.commandLineSwitches).toContainEqual(
				expect.objectContaining({ name: "disable-quic", beforeReady: true }),
			);
		} finally {
			process.argv = argv;
		}
	});

	it("ignores pending migration instead of accessing historical data", async () => {
		state.pendingMigration = {
			schemaVersion: 1,
			sourceHome: state.piSquareHome,
			targetHome: join(tempRoot, "target-home"),
		};

		await import("./entry.js");
		await vi.waitFor(() => expect(state.mainImported).toBe(true));

		expect(state.exitCodes).toEqual([]);
		expect(state.coldMigrationRan).toBe(false);
		expect(state.mainImported).toBe(true);
		expect(state.registeredSchemesCalls).toHaveLength(1);
		expect(state.setPathCalls).toHaveLength(2);
		expect(state.setPathCalls[0]?.beforeReady).toBe(true);
		expect(state.setPathCalls[0]?.path).toBe(join(state.piSquareHome, "electron-user-data"));
	});
});
