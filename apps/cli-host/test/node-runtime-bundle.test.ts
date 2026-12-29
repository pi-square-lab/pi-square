import { fork, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFile, link, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { useCliHome } from "./support/cli-home.js";

const compileScriptPath = fileURLToPath(new URL("../scripts/compile-standalone.mjs", import.meta.url));
const codingAgentPackageJson = fileURLToPath(new URL("../../../packages/coding-agent/package.json", import.meta.url));

interface ProcessResult {
	readonly code: number | null;
	readonly stdout: string;
	readonly stderr: string;
}

function runProcess(command: string, args: readonly string[], cwd: string): Promise<ProcessResult> {
	return new Promise((resolvePromise, rejectPromise) => {
		const child = spawn(command, [...args], { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
		});
		child.once("error", rejectPromise);
		child.once("exit", (code) => resolvePromise({ code, stdout, stderr }));
	});
}

/**
 * Desktop 安装包里的 `pi-square` 由 Go 启动器用 Electron 自带的 Node 运行这份 bundle，
 * 布局与 Resources/coding-agent 相同：bundle 在 dist/ 下，上一级是 coding-agent 的 package.json。
 */
describe("pi-square CLI bundle for Electron's Node runtime", () => {
	let root: string;
	let bundle: string;

	beforeAll(async () => {
		root = await mkdtemp(join(tmpdir(), "pi-square-cli-node-bundle-"));
		useCliHome(root);
		await mkdir(join(root, "dist"), { recursive: true });
		await copyFile(codingAgentPackageJson, join(root, "package.json"));
		bundle = join(root, "dist", "pi-square-cli.mjs");
		const build = await runProcess(
			process.execPath,
			[compileScriptPath, "--runtime", "node", "--outfile", bundle],
			root,
		);
		expect(build.code, `${build.stdout}\n${build.stderr}`).toBe(0);
	}, 180_000);

	afterAll(async () => {
		vi.unstubAllEnvs();
		await rm(root, { force: true, recursive: true });
	});

	it("emits one ESM entry and the Photon wasm beside it", async () => {
		expect((await readdir(join(root, "dist"))).sort()).toEqual(["photon_rs_bg.wasm", "pi-square-cli.mjs"]);
	});

	it("runs the top-level, action and version commands on plain Node from any directory", async () => {
		const elsewhere = tmpdir();
		const help = await runProcess(process.execPath, [bundle, "--help"], elsewhere);
		expect(help.code, help.stderr).toBe(0);
		expect(help.stdout).toContain("pi-square action <subcommand> [options]");

		const action = await runProcess(process.execPath, [bundle, "action", "--help"], elsewhere);
		expect(action.code, action.stderr).toBe(0);
		expect(action.stdout).toContain("pi-square action search [query]");

		const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")) as {
			version: string;
		};
		const versionResult = await runProcess(process.execPath, [bundle, "--version"], elsewhere);
		expect(versionResult.code, versionResult.stderr).toBe(0);
		expect(versionResult.stdout.trim()).toBe(version);
	}, 60_000);

	it("builds sibling private Durable entries without a CLI dispatch or workspace dependencies", async () => {
		const dist = join(root, "isolated");
		const names = ["durable-host", "durable-worker", "durable-probe"];
		await mkdir(dist);
		for (const name of names) {
			const entry = join(dist, `${name}.mjs`);
			const build = await runProcess(
				process.execPath,
				[compileScriptPath, "--entry", name, "--outfile", entry],
				root,
			);
			expect(build.code, `${build.stdout}\n${build.stderr}`).toBe(0);
			const denied = await runProcess(process.execPath, [entry, "../non-probe-directory"], root);
			expect(denied.code).not.toBe(0);
			expect(denied.stderr).toContain(
				name === "durable-probe" ? "Offline probe takes no arguments" : "Expected private probe IPC",
			);
			if (name === "durable-probe") continue;
			// 即使有私有 IPC 和正确角色，也不能把相对路径作为自检会话 ID。
			const child = fork(entry, ["../non-probe-directory"], {
				cwd: root,
				execArgv: [],
				env: {
					SystemRoot: process.env.SystemRoot,
					PI_SQUARE_DURABLE_ROLE: name.slice("durable-".length),
					PI_SQUARE_DURABLE_EPOCH: "1",
				},
				silent: true,
				timeout: 15_000,
			});
			let error = "";
			child.stderr?.on("data", (data) => {
				error += data;
			});
			const [code] = await once(child, "close");
			expect(code).toBe(1);
			expect(error).toContain("Invalid offline probe ID");
		}
		expect((await readdir(dist)).sort()).toEqual(names.map((name) => `${name}.mjs`).sort());
		// Windows 上 100 字符的 TEMP 再叠加桌面外层隔离目录，仍要留出 SQLite 相邻文件的空间。
		const base = await realpath(root);
		const work = join(base, "p".repeat(Math.max(1, 110 - base.length - 1)));
		await mkdir(work);
		const result = await runProcess(process.execPath, [join(dist, "durable-probe.mjs")], work);
		expect(result.code, result.stderr).toBe(0);
		expect(JSON.parse(result.stdout)).toEqual({ status: "reopened", messages: 4, operation: "verified" });
		expect(await readdir(work)).toEqual([]);
	}, 120_000);

	it.each(["worker", "host"])(
		"独立编译 managed-%s，但不允许 CLI 或错误的父进程直接使用",
		async (role) => {
			const dist = join(root, role);
			await mkdir(dist);
			const name = `managed-${role}`;
			const entry = join(dist, `${name}.mjs`);
			const build = await runProcess(
				process.execPath,
				[compileScriptPath, "--entry", name, "--outfile", entry],
				root,
			);
			expect(build.code, `${build.stdout}\n${build.stderr}`).toBe(0);
			expect(await readdir(dist)).toEqual([`${name}.mjs`]);
			const cwd = await realpath(await mkdtemp(join(root, "durable-model-")));
			const args = [cwd, randomUUID(), randomUUID(), "local", "text-only"];
			await writeFile(join(cwd, "owner"), String(process.pid));
			const direct = await runProcess(process.execPath, [entry, ...args], root);
			expect(direct.code).not.toBe(0);
			expect(direct.stdout).toBe("");
			expect(direct.stderr).toContain("Expected private managed IPC");
			async function denied(input: string[], reason: string, childRole = role) {
				const child = fork(entry, input, {
					cwd: root,
					execArgv: [],
					env: {
						SystemRoot: process.env.SystemRoot,
						PI_SQUARE_DURABLE_ROLE: childRole,
						PI_SQUARE_DURABLE_EPOCH: "1",
					},
					silent: true,
					timeout: 15_000,
				});
				let error = "";
				child.stderr?.on("data", (data) => {
					error += data;
				});
				const [code] = await once(child, "close");
				expect(code).toBe(1);
				expect(error).toContain(reason);
			}
			if (role === "worker") {
				await denied(args, "Expected private managed IPC", "host");
				await denied([...args, "unexpected"], "Expected private managed IPC");
				for (const [index, value] of [
					[0, `${cwd}/../${basename(cwd)}`],
					[0, basename(cwd)],
					[0, root],
					[1, "not-a-uuid"],
					[2, "not-a-uuid"],
					[3, "local/another"],
					[4, "invalid name"],
				] as const) {
					const invalid = [...args];
					invalid[index] = value;
					await denied(invalid, "Invalid managed binding");
				}
			}
			const marker = join(cwd, "owner");
			const alias = join(dist, "owner-link");
			await link(marker, alias);
			await denied(args, "Unknown managed owner");
			await rm(alias);
			await writeFile(marker, "0");
			await denied(args, "Unknown managed owner");
			expect(await readdir(cwd)).toEqual(["owner"]);
		},
		60_000,
	);

	it("账本入口拒绝未获监督器授权的直接启动", async () => {
		const entry = join(root, "ledger.mjs");
		const result = await runProcess(
			process.execPath,
			[compileScriptPath, "--entry", "ledger", "--outfile", entry],
			root,
		);
		expect(result.code, result.stderr).toBe(0);
		const refused = await runProcess(process.execPath, [entry], root);
		expect(refused.code).not.toBe(0);
		expect(refused.stderr).toContain("Expected private ledger IPC");
	}, 60000);

	it("离线目录不引入网络和子进程入口，独立线程查询空目录后退出", async () => {
		const entry = join(root, "durable-directory.mjs");
		const metadata = join(root, "directory.json");
		const build = await runProcess(
			process.execPath,
			[compileScriptPath, "--entry", "durable-directory", "--outfile", entry, "--metafile", metadata],
			root,
		);
		expect(build.code, `${build.stdout}\n${build.stderr}`).toBe(0);
		const { outputs } = JSON.parse(await readFile(metadata, "utf8"));
		const imports = outputs[basename(entry)].imports.map(({ path }: { path: string }) => path);
		expect(imports).toContain("node:sqlite");
		expect(imports.filter((name: string) => /^(?:node:)?(?:https?|net|tls|child_process)$/.test(name))).toEqual([]);
		const directory = await realpath(await mkdtemp(join(root, "sessions-")));
		async function query(request: Record<string, unknown>) {
			const worker = new Worker(entry, {
				execArgv: [],
				env: { SystemRoot: process.env.SystemRoot },
				workerData: {
					directory,
					binding: { cwd: directory, agentId: "agent", revision: "test" },
					families: [],
					request,
				},
			});
			const [[reply], [code]] = await Promise.all([once(worker, "message"), once(worker, "exit")]);
			expect(code).toBe(0);
			return reply;
		}
		const list = { kind: "list", activeFamilyPaths: [], ownershipOnly: false, reportUnavailable: true };
		await expect(query(list)).rejects.toThrow("Unowned Durable root");
		expect(await readdir(directory)).toEqual([]);
		expect(await query({ kind: "prepare", create: true })).toBe(true);
		expect(await query(list)).toEqual({ rows: [], problems: [] });
		const target = { kind: "window", path: join(directory, "untrusted.sqlite"), id: "other" };
		await expect(query({ ...target, window: { tail: true, limit: 40 } })).rejects.toThrow("Untrusted history");
		await expect(query({ ...target, window: { offset: 0, limit: 40, revision: 1 } })).rejects.toThrow(
			"Untrusted history",
		);
		for (const window of [
			{ offset: 0, limit: 10 },
			{ tail: true, limit: 129 },
			{ tail: true, limit: 1, offset: 0 },
		]) {
			await expect(query({ ...target, window })).rejects.toThrow("Invalid directory request");
		}
		expect(await readdir(directory)).toEqual([".pi-square-root"]);
	}, 60_000);

	it("rejects obsolete native executable targets", async () => {
		const result = await runProcess(
			process.execPath,
			[compileScriptPath, "--target", "linux-x64", "--outfile", join(root, "x.mjs")],
			root,
		);
		expect(result.code).not.toBe(0);
		expect(result.stderr).toContain("--target");
	});
});
