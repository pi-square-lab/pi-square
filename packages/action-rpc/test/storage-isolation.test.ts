import * as fs from "node:fs";
import * as asyncFs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	getActionRpcEndpointFilePath,
	getBootstrapPointerFilePath,
	getPiSquareConfigDirName,
	getPiSquareHomePath,
	readActionRpcEndpoint,
	readPiSquareBootstrapPointer,
	removeActionRpcEndpointIfOwned,
	writeActionRpcEndpoint,
	writePiSquareBootstrapPointer,
} from "../src/index.js";

vi.mock("node:fs", { spy: true });
vi.mock("node:fs/promises", { spy: true });

let sandbox: string;
let oldHome: string;
let bootstrap: string;
let options: { env: NodeJS.ProcessEnv; homeDir: string };

beforeEach(() => {
	sandbox = fs.mkdtempSync(join(tmpdir(), "pi-square-storage-"));
	oldHome = join(sandbox, ".tengen");
	bootstrap = join(sandbox, "bootstrap");
	options = { env: { PI_SQUARE_BOOTSTRAP_CONFIG_DIR: bootstrap }, homeDir: sandbox };
	fs.mkdirSync(oldHome);
	fs.writeFileSync(join(oldHome, "home-pointer.json"), JSON.stringify({ schemaVersion: 1, piSquareHome: oldHome }));
	fs.writeFileSync(
		join(oldHome, "action-server.json"),
		JSON.stringify({ transport: "http", url: "http://127.0.0.1:1234", token: "synthetic" }),
	);
	vi.clearAllMocks();
});

afterEach(() => {
	vi.unstubAllEnvs();
	fs.rmSync(sandbox, { recursive: true, force: true });
});

function accessTo(path: string, scope: "all" | "content" = "all"): string[] {
	return [
		...(scope === "all" ? [fs.existsSync, fs.lstatSync] : []),
		fs.readFileSync,
		fs.openSync,
		fs.readdirSync,
		fs.opendirSync,
		fs.mkdirSync,
		fs.writeFileSync,
		fs.renameSync,
		fs.rmSync,
		asyncFs.readFile,
	].flatMap((fn) =>
		vi
			.mocked(fn)
			.mock.calls.flatMap((args) =>
				args.filter((arg) => typeof arg === "string" && arg.startsWith(path)).map(String),
			),
	);
}

describe("pi-square storage ownership", () => {
	it("does not probe a legacy pointer or endpoint even with inherited overrides", async () => {
		const env = { ...options.env, TENGEN_BOOTSTRAP_CONFIG_DIR: oldHome };
		const pointer = readPiSquareBootstrapPointer({ ...options, env });
		vi.stubEnv("TENGEN_ACTION_RPC_ENDPOINT_FILE", join(oldHome, "action-server.json"));
		vi.stubEnv("PI_SQUARE_HOME", join(sandbox, ".pi-square"));
		const endpoint = await readActionRpcEndpoint().catch((error: unknown) => error);
		expect(accessTo(oldHome)).toEqual([]);
		expect(pointer).toBeNull();
		expect(endpoint).toMatchObject({ code: "ENOENT" });
		expect(
			getPiSquareHomePath({ ...options, env: { ...env, TENGEN_HOME: oldHome, TENGEN_CONFIG_DIR: ".tengen2" } }),
		).toBe(join(sandbox, ".pi-square"));
	});

	it("rejects an unowned populated root before reading its configuration or creating files", () => {
		const root = join(sandbox, ".pi-square");
		fs.mkdirSync(root);
		const config = join(root, "desktop-config.json");
		fs.writeFileSync(config, "synthetic");
		vi.clearAllMocks();
		expect(() => getPiSquareHomePath(options)).toThrow(/ownership/);
		expect(accessTo(config)).toEqual([]);
		expect(fs.readdirSync(root)).toEqual(["desktop-config.json"]);
	});

	it("refuses a junction in an ancestor before inspecting any child", () => {
		const alias = join(sandbox, "alias");
		fs.symlinkSync(oldHome, alias, "junction");
		vi.clearAllMocks();
		const child = join(alias, "child");
		expect(() => getPiSquareHomePath({ ...options, env: { PI_SQUARE_HOME: child } })).toThrow(/link/);
		expect(accessTo(child)).toEqual([]);
		expect(accessTo(oldHome)).toEqual([]);
	});

	it.each([".tengen", "Tengen", ".TENGEN2", "tengen2", ".tengen-dev", "../elsewhere", "..\\elsewhere"])(
		"rejects reserved or escaping storage names: %s",
		(name) => {
			expect(() => getPiSquareConfigDirName({ PI_SQUARE_CONFIG_DIR: name })).toThrow(/path/);
			const target = `${sandbox}/${name}/home`;
			expect(() => getPiSquareHomePath({ ...options, env: { PI_SQUARE_HOME: target } })).toThrow(/path/);
			expect(accessTo(sandbox)).toEqual([]);
		},
	);

	it("rejects a crossed pointer before touching its target", () => {
		expect(() => writePiSquareBootstrapPointer({ piSquareHome: oldHome }, options)).toThrow(/path/);
		expect(accessTo(oldHome)).toEqual([]);
		expect(fs.existsSync(bootstrap)).toBe(false);
	});

	it("never opens an unowned bootstrap pointer or follows a link to one", () => {
		const selected = getBootstrapPointerFilePath(options);
		fs.mkdirSync(bootstrap);
		fs.writeFileSync(selected, "private pointer");
		vi.clearAllMocks();
		expect(() => getPiSquareHomePath(options)).toThrow(/ownership/);
		expect(accessTo(selected)).toEqual([]);
		fs.rmSync(bootstrap, { recursive: true });
		fs.symlinkSync(oldHome, bootstrap, "junction");
		vi.clearAllMocks();
		expect(() => getPiSquareHomePath(options)).toThrow(/link/);
		expect(accessTo(selected)).toEqual([]);
		expect(accessTo(oldHome)).toEqual([]);
	});

	it("rejects a copied pointer, a replaced home and a missing home without creating a fallback", () => {
		const home = join(sandbox, "custom");
		const other = { ...options, env: { PI_SQUARE_BOOTSTRAP_CONFIG_DIR: join(sandbox, "other") } };
		writePiSquareBootstrapPointer({ piSquareHome: home }, options);
		writePiSquareBootstrapPointer({}, other);
		fs.copyFileSync(getBootstrapPointerFilePath(options), getBootstrapPointerFilePath(other));
		expect(() => getPiSquareHomePath(other)).toThrow(/bootstrap ownership/);
		const moved = join(sandbox, "moved");
		fs.renameSync(home, moved);
		expect(() => getPiSquareHomePath(options)).toThrow(/Missing/);
		expect(fs.existsSync(home)).toBe(false);
		fs.cpSync(moved, home, { recursive: true });
		expect(() => getPiSquareHomePath(options)).toThrow(/ownership/);
		fs.rmSync(home, { recursive: true });
		getPiSquareHomePath({ env: { PI_SQUARE_HOME: home } });
		expect(() => getPiSquareHomePath(options)).toThrow(/target ownership/);
		expect(fs.existsSync(join(sandbox, ".pi-square"))).toBe(false);
	});

	it("rejects a malformed, foreign or retargeted pointer instead of reading its target", () => {
		writePiSquareBootstrapPointer({ piSquareHome: join(sandbox, "custom") }, options);
		const file = getBootstrapPointerFilePath(options);
		const body = JSON.parse(fs.readFileSync(file, "utf8"));
		for (const patch of [
			{ schemaVersion: 1 },
			{ product: "tengen2" },
			{ piSquareHome: oldHome },
			{ updateCacheDir: oldHome, cacheId: "x" },
		]) {
			fs.writeFileSync(file, JSON.stringify({ ...body, ...patch }));
			expect(() => getPiSquareHomePath(options)).toThrow(/pointer/);
		}
		expect(accessTo(oldHome)).toEqual([]);
		expect(fs.existsSync(join(sandbox, ".pi-square"))).toBe(false);
	});

	it("rejects multi-linked owner markers, pointers and endpoints before reading or overwriting their bytes", async () => {
		const home = join(sandbox, "custom");
		writePiSquareBootstrapPointer({ piSquareHome: home }, options);
		const pointer = getBootstrapPointerFilePath(options);
		const file = getActionRpcEndpointFilePath(options);
		fs.linkSync(join(oldHome, "action-server.json"), file);
		vi.clearAllMocks();
		await expect(readActionRpcEndpoint(options)).rejects.toThrow(/link/);
		expect(() => writeActionRpcEndpoint(endpoint, options)).toThrow(/link/);
		expect(accessTo(file, "content")).toEqual([]);
		fs.rmSync(pointer);
		fs.linkSync(join(oldHome, "home-pointer.json"), pointer);
		vi.clearAllMocks();
		expect(() => readPiSquareBootstrapPointer(options)).toThrow(/link/);
		expect(() => writePiSquareBootstrapPointer({}, options)).toThrow(/link/);
		expect(accessTo(pointer, "content")).toEqual([]);
		const marker = join(home, ".pi-square-owner.json");
		fs.linkSync(marker, join(oldHome, "alias"));
		vi.clearAllMocks();
		expect(() => getPiSquareHomePath({ env: { PI_SQUARE_HOME: home } })).toThrow(/link/);
		expect(accessTo(marker, "content")).toEqual([]);
	});
});

const endpoint = { transport: "http" as const, url: "http://127.0.0.1:4321", token: "synthetic" };

describe("pi-square action endpoint", () => {
	it("publishes, reads, replaces and removes only the current server advertisement", async () => {
		await expect(readActionRpcEndpoint(options)).rejects.toMatchObject({ code: "ENOENT" });
		expect(fs.existsSync(join(sandbox, ".pi-square"))).toBe(false);
		writeActionRpcEndpoint(endpoint, options);
		await expect(readActionRpcEndpoint(options)).resolves.toEqual(endpoint);
		const next = { ...endpoint, token: "second" };
		writeActionRpcEndpoint(next, options);
		removeActionRpcEndpointIfOwned(endpoint, options);
		await expect(readActionRpcEndpoint(options)).resolves.toEqual(next);
		removeActionRpcEndpointIfOwned(next, options);
		await expect(readActionRpcEndpoint(options)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("rejects foreign paths before reading and rejects a copied endpoint even under another owned home", async () => {
		writeActionRpcEndpoint(endpoint, options);
		const path = getActionRpcEndpointFilePath(options);
		const other = { env: { PI_SQUARE_HOME: join(sandbox, "other") } };
		const otherPath = getActionRpcEndpointFilePath(other);
		fs.copyFileSync(path, otherPath);
		await expect(readActionRpcEndpoint(other)).rejects.toThrow(/ownership/);
		for (const override of [otherPath, join(oldHome, "action-server.json")]) {
			vi.clearAllMocks();
			options.env.PI_SQUARE_ACTION_RPC_ENDPOINT_FILE = override;
			await expect(readActionRpcEndpoint(options)).rejects.toThrow(/path/);
			expect(() => writeActionRpcEndpoint(endpoint, options)).toThrow(/path/);
			expect(accessTo(override)).toEqual([]);
		}
	});

	it("rejects previous endpoint formats and non-loopback addresses without exposing the token", async () => {
		writeActionRpcEndpoint(endpoint, options);
		const path = getActionRpcEndpointFilePath(options);
		const raw = JSON.parse(fs.readFileSync(path, "utf8"));
		fs.writeFileSync(path, JSON.stringify(endpoint));
		await expect(readActionRpcEndpoint(options)).rejects.toThrow(/ownership/);
		expect(() => writeActionRpcEndpoint(endpoint, options)).toThrow(/ownership/);
		expect(fs.readFileSync(path, "utf8")).toBe(JSON.stringify(endpoint));
		for (const url of ["https://example.invalid", "http://127.0.0.1:65536", "http://127.0.0.1:80@other"]) {
			fs.writeFileSync(path, JSON.stringify({ ...raw, url }));
			await expect(readActionRpcEndpoint(options)).rejects.toThrow(/^Invalid pi-square action server endpoint$/);
		}
		fs.writeFileSync(path, `not-json-${endpoint.token}`);
		await expect(readActionRpcEndpoint(options)).rejects.toThrow(/^Invalid pi-square storage JSON$/);
	});
});
