import { resolveMacSigningConfig } from "./mac-signing-config.mjs";
import { resolveUpdatePublishConfig } from "./resolve-update-publish-config.mjs";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { LINUX_RELEASE_TARGETS } from "./linux-packaging-contract.mjs";
import { resolveMacReleaseTargets } from "./mac-packaging-contract.mjs";
import { WINDOWS_RELEASE_TARGETS } from "./windows-packaging-contract.mjs";

const buildStageDir = join(tmpdir(), "pi-square-desktop-build");
const builderConfigPath = join(buildStageDir, "electron-builder.json");
const runtimeCoreLinuxSandboxDir = join(import.meta.dirname, "..", "..", "..", "packages", "runtime-core", "sandbox", "linux");
const buildInnoInstallerPath = join(import.meta.dirname, "build-inno-installer.mjs");

const platformArgMap = {
	linux: "--linux",
	mac: "--mac",
	win: "--win",
};

const archArgMap = {
	arm64: "--arm64",
	ia32: "--ia32",
	universal: "--universal",
	x64: "--x64",
};

const defaultTargetsByPlatform = {
	linux: LINUX_RELEASE_TARGETS,
	win: WINDOWS_RELEASE_TARGETS,
};

export function resolveDefaultTargets(platform, macAdhoc = false) {
	if (platform === "mac") return resolveMacReleaseTargets(macAdhoc);
	const targets = defaultTargetsByPlatform[platform];
	if (!targets) throw new Error(`Unsupported desktop build platform: ${platform}`);
	return [...targets];
}

export function resolveElectronBuilderTargets(platform, targets) {
	const usesInno = targets.some((target) => target.toLowerCase() === "inno");
	if (usesInno && platform !== "win") {
		throw new Error("The inno target requires a Windows build.");
	}
	if (!usesInno) return { targets: [...targets], usesInno: false };
	const builderTargets = ["dir"];
	for (const target of targets) {
		if (target.toLowerCase() === "inno" || builderTargets.includes(target)) continue;
		builderTargets.push(target);
	}
	return { targets: builderTargets, usesInno: true };
}

function resolveDefaultPlatform() {
	if (process.platform === "darwin") return "mac";
	if (process.platform === "win32") return "win";
	if (process.platform === "linux") return "linux";
	throw new Error(`Unsupported host platform for electron-builder: ${process.platform}`);
}

function parseCommaSeparatedValue(raw, fallback) {
	if (!raw) return [...fallback];
	return raw
		.split(",")
		.map((value) => value.trim())
		.filter(Boolean);
}

function parseCliOptions(argv) {
	const options = {
		archs: [],
		platform: undefined,
		publish: undefined,
		targets: [],
	};

	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		const nextArg = argv[index + 1];

		if (arg === "--platform") {
			if (!nextArg) throw new Error("Missing value for --platform");
			options.platform = nextArg.trim();
			index += 1;
			continue;
		}

		if (arg === "--arch") {
			if (!nextArg) throw new Error("Missing value for --arch");
			options.archs.push(...parseCommaSeparatedValue(nextArg.trim(), []));
			index += 1;
			continue;
		}

		if (arg === "--target") {
			if (!nextArg) throw new Error("Missing value for --target");
			options.targets.push(...parseCommaSeparatedValue(nextArg.trim(), []));
			index += 1;
			continue;
		}

		if (arg === "--publish") {
			if (!nextArg) throw new Error("Missing value for --publish");
			options.publish = nextArg.trim();
			index += 1;
			continue;
		}

		throw new Error(`Unknown argument: ${arg}`);
	}

	return options;
}

function resolveArchitectures(cliArchs) {
	const archs = cliArchs.length > 0 ? cliArchs : [process.arch];
	for (const arch of archs) {
		if (!(arch in archArgMap)) {
			throw new Error(`Unsupported desktop build arch: ${arch}`);
		}
	}
	return archs;
}

function assertBuildStageExists() {
	if (!existsSync(builderConfigPath)) {
		throw new Error(`electron-builder config not found: ${builderConfigPath}. Run prepare:desktop-pack first.`);
	}
}

function assertLinuxSandboxBinaries(archs) {
	for (const arch of archs) {
		const binaryPath = join(runtimeCoreLinuxSandboxDir, arch, "bwrap");
		if (!existsSync(binaryPath)) {
			throw new Error(
				`Missing bundled bubblewrap for Linux arch ${arch}: ${binaryPath}. Build or provide the matching bwrap binary before packaging Linux artifacts.`,
			);
		}
	}
}

export function resolveElectronBuilderPublishMode(explicitMode) {
	if (explicitMode !== undefined && explicitMode !== "never") throw new Error("pi-square publishing is not authorized");
	return "never";
}

export function resolveElectronBuilderArtifactOptions({ config, platform, targets, publish }) {
	if (config.appId !== "dev.pi-square.desktop" || config.productName !== "pi-square" || config.executableName !== "pi-square" ||
		config.publish !== null || config.mac?.identity !== null || config.mac.notarize !== false || config.dmg?.writeUpdateInfo !== false ||
		config.win?.signtoolOptions || config.win?.azureSignOptions || config.win?.sign || config.win?.publish || config.mac.publish || config.linux?.publish ||
		config.forceCodeSigning || config.afterSign || targets.some((target) => target.startsWith("-"))) {
		throw new Error("Expected unsigned pi-square QA staging without publishing");
	}
	return { targets: targets.length > 0 ? targets : resolveDefaultTargets(platform), publishMode: resolveElectronBuilderPublishMode(publish) };
}

// 暂存目录是已裁剪的实体依赖树，不是 pnpm 工作区。继承调用者标记会让
// electron-builder 反查工作区，重新带入其他架构的原生库。
export function stagedBuilderEnvironment(parent) {
	resolveMacSigningConfig(parent);
	resolveUpdatePublishConfig(parent);
	const env = { ...parent, CSC_IDENTITY_AUTO_DISCOVERY: "false" };
	for (const key of Object.keys(env)) if (/^TENGEN2?_|^(?:GH_TOKEN|GITHUB_TOKEN|GITLAB_TOKEN|KEY_PASSWORD)$/i.test(key)) delete env[key];
	delete env.npm_config_user_agent;
	delete env.npm_execpath;
	return env;
}

function main() {
	assertBuildStageExists();
	const cliOptions = parseCliOptions(process.argv.slice(2));

	const platform = cliOptions.platform || resolveDefaultPlatform();
	if (!(platform in platformArgMap)) {
		throw new Error(`Unsupported desktop build platform: ${platform}`);
	}

	const archs = resolveArchitectures(cliOptions.archs);
	if (platform === "linux") {
		assertLinuxSandboxBinaries(archs);
	}

	const config = JSON.parse(readFileSync(builderConfigPath, "utf8"));
	const { targets, publishMode } = resolveElectronBuilderArtifactOptions({ ...cliOptions, config, platform, archs });
	const { targets: electronBuilderTargets, usesInno } = resolveElectronBuilderTargets(platform, targets);
	if (usesInno && process.platform !== "win32") {
		throw new Error("The inno target requires a Windows build host.");
	}
	if (usesInno && cliOptions.publish) {
		throw new Error("The inno target creates custom artifacts; publish them through the release workflow.");
	}
	const args = [
		fileURLToPath(import.meta.resolve("electron-builder/cli.js")),
		`--project=${buildStageDir}`,
		`--config=${builderConfigPath}`,
		platformArgMap[platform],
		...electronBuilderTargets,
		...archs.map((arch) => archArgMap[arch]),
		`--publish=${publishMode}`,
	];

	console.log(
		`[run-electron-builder] platform=${platform} archs=${archs.join(",")} targets=${targets.join(",")} stage=${buildStageDir}`,
	);

	execFileSync(process.execPath, args, { stdio: "inherit", env: stagedBuilderEnvironment(process.env) });

	if (usesInno) {
		for (const arch of archs) {
			execFileSync(process.platform === "win32" ? "node.exe" : "node", [buildInnoInstallerPath, "--arch", arch], {
				stdio: "inherit",
			});
		}
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
