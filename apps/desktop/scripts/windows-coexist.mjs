import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stagedBuilderEnvironment } from "./run-electron-builder.js";

// 与正式 AppId、Inno AppId 和由正式 AppId 派生的 MSI UpgradeCode 无关；仅测试版各代共享。
export const testUpgradeCode = "3E25AF48-77B4-4AE7-BD21-66C24ED053C4";

export function coexistConfig(staged, version) {
	if (!/^\d+\.\d+\.\d+$/.test(version) || staged.appId !== "com.tengen.desktop" || !staged.asar)
		throw new Error("Expected a staged Desktop build and numeric test version");
	// 使用白名单，不能从正式配置继承协议、关联、安装钩子、签名或发布目标。
	return {
		appId: "com.tengen2.desktop",
		productName: "tengen2",
		executableName: "tengen2",
		extraMetadata: { name: "tengen2", productName: "tengen2", version, description: "tengen2" },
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
		win: { target: ["msi"], icon: "build/icon.ico", artifactName: "tengen2-${version}-win-${arch}.${ext}" },
		msi: {
			upgradeCode: testUpgradeCode,
			perMachine: false,
			createDesktopShortcut: false,
			createStartMenuShortcut: false,
			runAfterFinish: false,
		},
		// WiX 4 仍以 MAX_PATH 打开插件的长文件名，不能在正式 release 下继续加深目录。
		directories: { output: join(import.meta.dirname, "../../..", "dist", "tengen2", version) },
	};
}

if (import.meta.main) {
	if (process.platform !== "win32" || process.arch !== "x64" || process.env.TENGEN_BUILD_ENV !== "test" || process.argv.length !== 3)
		throw new Error("Expected Windows x64, TENGEN_BUILD_ENV=test and one local QA version");
	const stage = join(tmpdir(), "tengen-desktop-build");
	const main = join(stage, "main");
	const modules = readdirSync(main).filter((file) => file.endsWith(".js")).map((file) => readFileSync(join(main, file), "utf8"));
	if (!["--tengen2-smoke", "Desktop CLI unavailable in Windows coexist build"].every((marker) => modules.some((source) => source.includes(marker))))
		throw new Error("Rebuild Desktop with the coexist bootstrap before packaging");
	const config = coexistConfig(JSON.parse(readFileSync(join(stage, "electron-builder.json"), "utf8")), process.argv[2]);
	const output = config.directories.output;
	mkdirSync(join(output, ".."), { recursive: true });
	mkdirSync(output);
	const path = join(output, "coexist.json");
	writeFileSync(path, JSON.stringify(config), { flag: "wx" });
	const env = stagedBuilderEnvironment(process.env);
	for (const key of Object.keys(env)) if (/^(?:WIN_)?CSC_|^TENGEN_/i.test(key)) delete env[key];
	env.CSC_IDENTITY_AUTO_DISCOVERY = "false";
	execFileSync(process.execPath, [fileURLToPath(import.meta.resolve("electron-builder/cli.js")), `--project=${stage}`, `--config=${path}`, "--win", "msi", "--x64", "--publish=never"], { env, stdio: "inherit" });
}
