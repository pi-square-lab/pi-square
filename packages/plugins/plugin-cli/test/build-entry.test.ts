import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "..");
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
let dir: string;
let bin: string;

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "plugin-cli-entry-"));
	bin = join(dir, manifest.bin["pi-square-plugin-cli"]);
	execFileSync("pnpm", ["exec", "vp", "pack", "--out-dir", join(dir, "dist")], { cwd: root });
});

afterAll(() => {
	if (dir) rmSync(dir, { recursive: true, force: true });
});

it("按公开 bin 和 exports 运行真实构建入口", () => {
	const output = execFileSync(process.execPath, [bin, "--help"], { encoding: "utf8" });
	expect(output).toContain("pi-square-plugin-cli init");
	expect(output).toContain("pi-square-plugin-cli add");
	expect(manifest.main).toBe(manifest.exports["."].import);
	execFileSync(process.execPath, ["--check", join(dir, manifest.main)]);
});

it("add 和 docs --check-latest 保留 npm 配置，但不向 npm 传递旧产品环境", () => {
	const sdk = join(dir, "node_modules", "@pi-square-lab", "plugin-sdk");
	mkdirSync(join(sdk, "docs"), { recursive: true });
	writeFileSync(join(sdk, "docs", "README.md"), "# manual");
	writeFileSync(join(sdk, "package.json"), JSON.stringify({ version: "0.1.0" }));
	const npm = join(dir, "npm.cjs");
	writeFileSync(
		npm,
		`
		const { appendFileSync } = require("node:fs");
		const command = process.argv[2];
		const { npm_config_registry, PI_SQUARE_HOME, NOT_TENGEN_HOME } = process.env;
		const retired = ["TENGEN_HOME", "tengen2_token", "TeNgEn_Key", "TENGEN2_HOME"].filter(key => key in process.env);
		const observed = { command, npm_config_registry, PI_SQUARE_HOME, NOT_TENGEN_HOME, retired };
		appendFileSync("observations.jsonl", JSON.stringify(observed) + "\\n");
		if (command === "view") console.log(JSON.stringify("0.2.0"));
		else { console.error("offline pack failure"); process.exitCode = 1; }
	`,
	);
	const preserved = {
		npm_config_registry: "https://registry.invalid/",
		PI_SQUARE_HOME: join(dir, "isolated"),
		NOT_TENGEN_HOME: "keep",
	};
	const run = (...args: string[]) =>
		spawnSync(process.execPath, [bin, ...args, "--json"], {
			cwd: dir,
			encoding: "utf8",
			env: {
				...preserved,
				npm_execpath: npm,
				HOME: dir,
				USERPROFILE: dir,
				TEMP: dir,
				TMP: dir,
				TMPDIR: dir,
				TENGEN_HOME: "old",
				tengen2_token: "old",
				TeNgEn_Key: "old",
				TENGEN2_HOME: "old",
			},
		});
	const add = run("add", "@example/demo");
	expect(add.status, add.stderr).toBe(5);
	expect(JSON.parse(add.stdout)).toMatchObject({
		ok: false,
		error: { code: "PLUGIN_ADD_FAILED", message: "offline pack failure" },
	});
	const docs = run("docs", "--check-latest");
	expect(docs.status, docs.stderr).toBe(0);
	expect(JSON.parse(docs.stdout)).toMatchObject({ sdkVersion: "0.1.0", latestVersion: "0.2.0", outdated: true });
	const observations = readFileSync(join(dir, "observations.jsonl"), "utf8").trim().split("\n");
	expect(observations.map((line) => JSON.parse(line))).toEqual([
		{ command: "pack", ...preserved, retired: [] },
		{ command: "view", ...preserved, retired: [] },
	]);
});
