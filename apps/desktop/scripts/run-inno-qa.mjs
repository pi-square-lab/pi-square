import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { resolveInnoCompiler } from "./build-inno-installer.mjs";
import { verifyInnoQa } from "./verify-inno-qa.mjs";
import { digest, prepareSandbox } from "./windows-sandbox-qa.mjs";

const require = createRequire(import.meta.url);
const desktop = join(import.meta.dirname, "..");
const root = join(desktop, "../..");
const releaseDir = join(desktop, "release");
const run = (cmd, args) => execFileSync(cmd, args, { cwd: root, encoding: "utf8", windowsHide: true }).trim();

function sourceCommit() {
	// 开发文档不参与打包；应用、工作区依赖与配置须全部来自同一提交。
	if (run("git", ["status", "--porcelain", "--untracked-files=normal", "--", ".", ":(exclude)docs/**"]))
		throw new Error("[inno-qa] uncommitted build inputs");
	return run("git", ["rev-parse", "HEAD"]);
}

export function checkQaEnvironment(env) {
	if (
		env.PI_SQUARE_BUILD_ENV !== "test" ||
		env.PI_SQUARE_VENDOR_PLATFORM !== "win32-x64" ||
		!isAbsolute(env.PI_SQUARE_INNO_SETUP_COMPILER ?? "")
	)
		throw new Error("[inno-qa] explicit test x64 compiler required");
	if (
		Object.entries(env).some(
			([key, value]) =>
				value &&
				/^(?:TENGEN2?_|CSC_|WIN_CSC_|PI_SQUARE_(?:UPDATE_|PUBLISH_|E2E_UPDATE_)|GH_TOKEN$|GITHUB_TOKEN$|GITLAB_TOKEN$|KEY_PASSWORD$)/i.test(
					key,
				) &&
				!(key === "CSC_IDENTITY_AUTO_DISCOVERY" && value === "false"),
		)
	)
		throw new Error("[inno-qa] signing, legacy or publishing environment not allowed");
}

async function main() {
	if (process.platform !== "win32" || process.arch !== "x64") throw new Error("[inno-qa] Windows x64 required");
	checkQaEnvironment(process.env);
	const clientCommit = sourceCommit();
	if (
		[root, desktop].some((dir) =>
			[".env", ".env.test", ".env.local", ".env.test.local", ".env.production", ".env.production.local"].some(
				(name) => existsSync(join(dir, name)),
			),
		)
	)
		throw new Error("[inno-qa] local build configuration not allowed");
	if (existsSync(releaseDir) && readdirSync(releaseDir).length)
		throw new Error("[inno-qa] use an empty output directory");
	const compiler = resolveInnoCompiler();
	const isccSha256 = digest(readFileSync(compiler));
	// ISCC.exe 的文件版本为 0.0.0.0；固定已验签官方便携包中实测的 6.7.4 编译器。
	if (
		compiler !== process.env.PI_SQUARE_INNO_SETUP_COMPILER ||
		isccSha256 !== "f02fa0e5f237b47d7ed1edae9b991866ec94fe02af61eb6a73e94f92fe8e0604"
	)
		throw new Error("[inno-qa] unexpected ISCC binary");
	const tools = {
		node: process.versions.node,
		pnpm: process.env.npm_config_user_agent?.match(/^pnpm\/(\d+\.\d+\.\d+)/)?.[1],
		go: run("go", ["version"]),
		electron: require("electron/package.json").version,
		electronBuilder: require("electron-builder/package.json").version,
		iscc: "6.7.4",
		isccSha256,
	};
	if (!tools.pnpm || !process.env.npm_execpath) throw new Error("[inno-qa] use the workspace pnpm entry");
	const sandbox = prepareSandbox();
	const version = process.env.PI_SQUARE_DESKTOP_BUILD_VERSION?.trim() || require("../package.json").version;
	const scratch = mkdtempSync(join(tmpdir(), "pi-square-inno-qa-"));
	try {
		const pnpm = process.env.npm_execpath;
		const [command, ...args] = /\.exe$/i.test(pnpm) ? [pnpm] : [process.execPath, pnpm];
		execFileSync(command, [...args, "run", "package:win:inno"], {
			cwd: desktop,
			stdio: "inherit",
			env: { ...process.env, TEMP: scratch, TMP: scratch, CSC_IDENTITY_AUTO_DISCOVERY: "false" },
		});
		if (sourceCommit() !== clientCommit || digest(readFileSync(compiler)) !== isccSha256)
			throw new Error("[inno-qa] build inputs changed");
		const report = await verifyInnoQa({ releaseDir, version, sandbox, clientCommit, tools });
		const { name, sha256 } = report.installer;
		writeFileSync(join(releaseDir, `${name}.sha256`), `${sha256}  ${name}\n`, { flag: "wx" });
		writeFileSync(join(releaseDir, `${name}.qa.json`), `${JSON.stringify(report, null, 2)}\n`, { flag: "wx" });
		console.log(`[inno-qa] G0 ${name} SHA256=${sha256}; installation not run`);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
