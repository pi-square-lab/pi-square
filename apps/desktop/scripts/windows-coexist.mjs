import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stagedBuilderEnvironment } from "./run-electron-builder.js";

// pi-square 的 QA MSI 升级族，不接管旧产品或 Inno 安装。
export const testUpgradeCode = "7F2AB559-086C-4C5B-9C41-2456ED39BCC8";

// Windows Installer 只比较前三段；禁止前导零，避免不同目录映射到同一版本。
export function msiVersionNumber(version) {
	if (typeof version === "string" && /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,4})$/.test(version)) {
		const [major, minor, build] = version.split(".").map(Number);
		if (major <= 255 && minor <= 255 && build <= 65535) return (major * 256 + minor) * 65536 + build;
	}
	throw new Error("Expected a canonical MSI version within 255.255.65535");
}

export function coexistConfig(staged, version) {
	msiVersionNumber(version);
	if (staged.appId !== "dev.pi-square.desktop" || staged.publish !== null || !staged.asar)
		throw new Error("Expected a staged Desktop build");
	// 使用白名单，不能从正式配置继承协议、关联、安装钩子、签名或发布目标。
	return {
		appId: "dev.pi-square.desktop",
		productName: "pi-square",
		executableName: "pi-square",
		extraMetadata: { name: "pi-square", productName: "pi-square", version, description: "pi-square" },
		afterPack: join(import.meta.dirname, "after-pack.mjs"),
		electronVersion: staged.electronVersion,
		electronLanguages: staged.electronLanguages,
		npmRebuild: false,
		publish: null,
		protocols: [],
		fileAssociations: [],
		files: staged.files,
		extraResources: staged.extraResources,
		asar: true,
		asarUnpack: staged.asarUnpack,
		disableSanityCheckAsar: staged.disableSanityCheckAsar,
		win: { target: ["msi"], icon: "build/icon.ico", artifactName: "pi-square-${version}-win-${arch}.${ext}" },
		msi: {
			upgradeCode: testUpgradeCode,
			perMachine: false,
			createDesktopShortcut: false,
			createStartMenuShortcut: false,
			runAfterFinish: false,
		},
		// WiX 4 仍以 MAX_PATH 打开插件的长文件名，不能在正式 release 下继续加深目录。
		directories: { output: join(import.meta.dirname, "../../..", "dist", "pi-square", version) },
	};
}

if (import.meta.main) {
	if (process.platform !== "win32" || process.arch !== "x64" || process.env.PI_SQUARE_BUILD_ENV !== "test" || process.argv.length !== 3)
		throw new Error("Expected Windows x64, PI_SQUARE_BUILD_ENV=test and one local QA version");
	const stage = join(tmpdir(), "pi-square-desktop-build");
	const main = join(stage, "main");
	const modules = readdirSync(main).filter((file) => file.endsWith(".js")).map((file) => readFileSync(join(main, file), "utf8"));
	if (!["--pi-square-smoke", "Mismatched Windows application identity"].every((marker) => modules.some((source) => source.includes(marker))))
		throw new Error("Rebuild Desktop with the coexist bootstrap before packaging");
	const config = coexistConfig(JSON.parse(readFileSync(join(stage, "electron-builder.json"), "utf8")), process.argv[2]);
	const output = config.directories.output;
	mkdirSync(join(output, ".."), { recursive: true });
	mkdirSync(output);
	const path = join(output, "coexist.json");
	writeFileSync(path, JSON.stringify(config), { flag: "wx" });
	const env = stagedBuilderEnvironment(process.env);
	for (const key of Object.keys(env)) if (/^PI_SQUARE_/i.test(key)) delete env[key];
	env.CSC_IDENTITY_AUTO_DISCOVERY = "false";
	execFileSync(process.execPath, [fileURLToPath(import.meta.resolve("electron-builder/cli.js")), `--project=${stage}`, `--config=${path}`, "--win", "msi", "--x64", "--publish=never"], { env, stdio: "inherit" });
}
