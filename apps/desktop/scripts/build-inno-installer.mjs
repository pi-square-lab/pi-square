import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { stringify } from "yaml";
import { verifyWindowsExecutableBranding, verifyWindowsLayoutBranding } from "./windows-executable-branding.mjs";
import {
	brandInstallerExecutable,
	buildWindowsInstallerShell,
	packInstallerWithOverlay,
} from "./windows-installer-shell.mjs";
import { windowsAppUpdateConfigPath } from "./windows-version-layout.mjs";

const require = createRequire(import.meta.url);
const { appBuilderPath } = require("app-builder-bin");
const projectRoot = join(import.meta.dirname, "..");
const buildStageDir = join(tmpdir(), "pi-square-desktop-build");
const releaseDir = join(projectRoot, "release");
const installerScript = join(projectRoot, "build", "installer.iss");

function readOption(name) {
	const index = process.argv.indexOf(name);
	if (index < 0 || !process.argv[index + 1]) throw new Error(`[build-inno] missing ${name}`);
	return process.argv[index + 1];
}

export function resolveInnoCompiler(environment = process.env) {
	const configured = environment.PI_SQUARE_INNO_SETUP_COMPILER?.trim();
	const candidates = [
		configured,
		environment.LOCALAPPDATA
			? join(environment.LOCALAPPDATA, "Programs", "Inno Setup 6", "ISCC.exe")
			: undefined,
		environment.ProgramFiles ? join(environment.ProgramFiles, "Inno Setup 6", "ISCC.exe") : undefined,
		environment["ProgramFiles(x86)"]
			? join(environment["ProgramFiles(x86)"], "Inno Setup 6", "ISCC.exe")
			: undefined,
	].filter(Boolean);
	const compiler = candidates.find((candidate) => existsSync(candidate));
	if (compiler) return compiler;
	throw new Error(
		"[build-inno] Inno Setup 6 compiler not found. Install it or set PI_SQUARE_INNO_SETUP_COMPILER to ISCC.exe.",
	);
}

// electron-builder 只给 x64 用不带架构名的 win-unpacked，其余架构是 win-<arch>-unpacked。
const UNPACKED_DIRECTORY_BY_ARCH = { x64: "win-unpacked", arm64: "win-arm64-unpacked" };

export function unpackedDirectory(arch, root = releaseDir) {
	const directory = UNPACKED_DIRECTORY_BY_ARCH[arch];
	if (!directory) throw new Error(`[build-inno] unsupported Windows architecture: ${arch}`);
	return join(root, directory);
}

// 手工安装包不能携带可激活的更新配置。
export function assertAppUpdateConfig(sourceDir, version, publishConfig) {
	if (publishConfig || existsSync(windowsAppUpdateConfigPath(sourceDir, version))) {
		throw new Error("[build-inno] update channel is not authorized");
	}
}

async function collectVerificationFiles(root, relativeRoot = "") {
	const files = [];
	for (const entry of await readdir(join(root, relativeRoot), { withFileTypes: true })) {
		const relativePath = join(relativeRoot, entry.name);
		if (entry.isDirectory()) {
			files.push(...(await collectVerificationFiles(root, relativePath)));
		} else if (entry.isFile() && entry.name !== ".install-complete") {
			files.push({ path: relativePath.replaceAll("\\", "/"), size: (await stat(join(root, relativePath))).size });
		}
	}
	return files;
}

export function buildWindowsUpdateMetadata({
	version,
	arch,
	fileName,
	sha512,
	size,
	releaseDate = new Date().toISOString(),
	releaseNotes,
}) {
	return {
		version,
		platforms: [`win32-${arch}`],
		files: [
			{
				url: fileName,
				sha512,
				size,
			},
		],
		path: fileName,
		sha512,
		releaseDate,
		...(typeof releaseNotes === "string" ? { releaseNotes } : {}),
	};
}

export async function writeInnoVerificationManifest(sourceVersionDir, manifestPath, version) {
	const files = await collectVerificationFiles(sourceVersionDir);
	files.sort((left, right) => left.path.localeCompare(right.path));
	const manifest = { version, files };
	await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
	return manifest;
}

const MiB = 1024 * 1024;
// 安装前不依赖选项状态。64 MiB 余量包括卸载程序、日志、两份快捷方式私有副本和文件系统开销。
const installReserve = 64 * MiB;
const uninstallFiles = ["unins000.exe", "unins000.dat", "unins000.msg", "desktop.lnk", "start-menu.lnk"];

export async function innoInstallBudget(sourceDir, { version, files }) {
	let bytes = installReserve;
	let maxRelativePath = Math.max(...uninstallFiles.map((name) => `uninstall-inno/${name}`.length));
	for (const name of ["pi-square.exe", "current.json"]) {
		const file = await lstat(join(sourceDir, name));
		if (!file.isFile() || file.nlink !== 1 || !file.size) throw new Error(`[build-inno] invalid root file: ${name}`);
		bytes += file.size;
		maxRelativePath = Math.max(maxRelativePath, name.length);
	}
	// Inno 的 Length 和 JS 的 length 均按 UTF-16 码元计；根目录后的分隔符由向导另计。
	for (const { path, size } of files) {
		if (!Number.isSafeInteger(size) || size < 0) throw new Error("[build-inno] invalid install budget size");
		bytes += size;
		maxRelativePath = Math.max(maxRelativePath, `versions/${version}/${path}`.length);
	}
	const requiredMiB = Math.ceil(bytes / MiB);
	if (!Number.isSafeInteger(bytes) || requiredMiB > 0x7fffffff) throw new Error("[build-inno] install budget overflow");
	return { maxRelativePath, requiredMiB };
}

export function compilerWorkPrefix(temp = tmpdir(), workspace = join(projectRoot, "../..")) {
	// QA 临时根可能比工作树更深。联接只有足够短，才不会让插件资源超过 ISCC 的路径预算。
	return join(temp.length < workspace.length ? temp : workspace, ".tmp-i");
}

async function main() {
	const arch = readOption("--arch");
	const sourceDir = unpackedDirectory(arch);
	const stagePackage = JSON.parse(await readFile(join(buildStageDir, "package.json"), "utf8"));
	const builderConfig = JSON.parse(await readFile(join(buildStageDir, "electron-builder.json"), "utf8"));
	const version = stagePackage.version;
	if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) {
		throw new Error(`[build-inno] invalid staged version: ${version}`);
	}
	if (!existsSync(join(sourceDir, "versions", version, "pi-square.exe"))) {
		throw new Error(`[build-inno] versioned Electron output not found: ${sourceDir}`);
	}

	await verifyWindowsLayoutBranding(sourceDir, version);

	if (builderConfig.appId !== "dev.pi-square.desktop" || stagePackage.name !== "pi-square" || builderConfig.publish !== null)
		throw new Error("Invalid pi-square QA staging");
	const publishConfig = builderConfig.publish;
	assertAppUpdateConfig(sourceDir, version, publishConfig);
	const fileName = `pi-square-${version}-win-${arch}.exe`;
	const verificationManifestPath = join(releaseDir, `${fileName}.files.json`);
	const manifest = await writeInnoVerificationManifest(
		join(sourceDir, "versions", version),
		verificationManifestPath,
		version,
	);
	const { maxRelativePath, requiredMiB } = await innoInstallBudget(sourceDir, manifest);

	const compiler = resolveInnoCompiler();
	const compilerWorkDir = await mkdtemp(compilerWorkPrefix());
	const shortSourceDir = join(compilerWorkDir, "src");
	const innoOutputDir = join(compilerWorkDir, "inno");
	const shellStubPath = join(compilerWorkDir, `pi-square-shell-${arch}.exe`);
	const installerPath = join(releaseDir, fileName);
	try {
		await mkdir(innoOutputDir);
		await symlink(sourceDir, shortSourceDir, "junction");
		execFileSync(
			compiler,
			[
				"/Qp",
				`/DAppVersion=${version}`,
				`/DSourceDir=${shortSourceDir}`,
				`/DOutputDir=${innoOutputDir}`,
				`/DArch=${arch}`,
				`/DMaxRelativePath=${maxRelativePath}`,
				`/DRequiredMiB=${requiredMiB}`,
				installerScript,
			],
			{ stdio: "inherit" },
		);

		const innerInstallerPath = join(innoOutputDir, fileName);
		if (!existsSync(innerInstallerPath)) {
			throw new Error(`[build-inno] inner Inno installer not found: ${innerInstallerPath}`);
		}

		buildWindowsInstallerShell({
			arch,
			version,
			outputPath: shellStubPath,
		});
		await brandInstallerExecutable({
			executablePath: shellStubPath,
			version,
			arch,
		});
		await verifyWindowsExecutableBranding(shellStubPath);
		await packInstallerWithOverlay({
			stubPath: shellStubPath,
			payloadPath: innerInstallerPath,
			outputPath: installerPath,
		});
	} finally {
		await rm(compilerWorkDir, { recursive: true, force: true });
	}

	if (!existsSync(installerPath)) throw new Error(`[build-inno] installer not found: ${installerPath}`);
	const blockmapPath = `${installerPath}.blockmap`;
	const blockmapOutput = execFileSync(
		appBuilderPath,
		["blockmap", `--input=${installerPath}`, `--output=${blockmapPath}`, "--compression=gzip"],
		{ encoding: "utf8" },
	).trim();
	const blockmapMetadata = JSON.parse(blockmapOutput);
	const installerStat = await stat(installerPath);
	if (blockmapMetadata.size !== installerStat.size || typeof blockmapMetadata.sha512 !== "string") {
		throw new Error("[build-inno] app-builder returned invalid installer metadata");
	}

	const metadata = buildWindowsUpdateMetadata({
		version,
		arch,
		fileName,
		sha512: blockmapMetadata.sha512,
		size: installerStat.size,
		releaseNotes: builderConfig.releaseInfo?.releaseNotes,
	});
	await writeFile(join(releaseDir, "latest.yml"), stringify(metadata), "utf8");
	console.log(`[build-inno] created ${fileName}, ${fileName}.blockmap, ${fileName}.files.json, latest.yml`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
