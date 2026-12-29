import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { DURABLE_ENTRIES, durableEntryPath, findMissingDurableEntries } from "./packaged-resource-contract.mjs";

function requireBundles(resourcesDir) {
	const missing = findMissingDurableEntries(resourcesDir);
	if (missing.length) throw new Error(`Missing Durable bundles: ${missing.join(", ")}`);
}

// 不经 Desktop Main 的 Vite 构建，避免把 Worker/Host 的 node:sqlite 替换成 undici 探测用的 shim。
export function stageDurableEntries(resourcesDir, cliCompiler) {
	for (const entry of DURABLE_ENTRIES) {
		const outfile = durableEntryPath(resourcesDir, entry);
		execFileSync(process.execPath, [cliCompiler, "--entry", entry, "--outfile", outfile], {
			cwd: join(import.meta.dirname, ".."),
			stdio: "inherit",
		});
	}
	requireBundles(resourcesDir);
}

export function runDurableProbe(executable, resourcesDir) {
	requireBundles(resourcesDir);
	// 探针另建私有会话和收据树，为 Windows SQLite 文件及其相邻文件保留路径预算。
	const cwd = mkdtempSync(join(tmpdir(), "dp-"));
	try {
		// 只继承 Windows 系统根；不向探针传递用户配置、NODE_OPTIONS 或网络凭证。
		const stdout = execFileSync(executable, [durableEntryPath(resourcesDir, "durable-probe")], {
			cwd,
			env: { SystemRoot: process.env.SystemRoot, ELECTRON_RUN_AS_NODE: "1", HOME: cwd, USERPROFILE: cwd },
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			timeout: 90_000,
			killSignal: "SIGKILL",
			windowsHide: true,
		});
		const result = JSON.parse(stdout);
		if (!isDeepStrictEqual(result, { status: "reopened", messages: 4, operation: "verified" })) {
			throw new Error("Unexpected Durable probe result");
		}
		return result;
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
}

if (import.meta.main && process.argv[2] === "--stage-dev" && process.argv.length === 3) {
	const resources = join(import.meta.dirname, "..", ".artifacts");
	const compiler = join(import.meta.dirname, "../../cli-host/scripts/compile-standalone.mjs");
	stageDurableEntries(resources, compiler);
	execFileSync(process.execPath, [compiler, "--entry", "rpc", "--outfile", durableEntryPath(resources, "agent-rpc-cli")], { stdio: "inherit" });
} else if (import.meta.main) {
	if (process.argv.length !== 3) throw new Error("Expected only the packaged Electron executable");
	const executable = resolve(process.argv[2]);
	if (!statSync(executable).isFile()) throw new Error("Expected a packaged Electron executable file");
	const binaryDir = dirname(executable);
	const resourcesDir = process.platform === "darwin" ? join(binaryDir, "..", "Resources") : join(binaryDir, "resources");
	console.log(JSON.stringify(runDurableProbe(executable, resourcesDir)));
}
