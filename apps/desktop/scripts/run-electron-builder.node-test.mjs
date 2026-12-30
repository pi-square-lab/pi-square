import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { validateDesktopBuildEnvironment } from "./desktop-build-environment.mjs";
import { LINUX_PACKAGE_METADATA, LINUX_RELEASE_TARGETS } from "./linux-packaging-contract.mjs";
import { resolveMacPackagingConfig } from "./mac-packaging-contract.mjs";
import {
	resolveDefaultTargets,
	resolveElectronBuilderArtifactOptions,
	resolveElectronBuilderPublishMode,
	resolveElectronBuilderTargets,
	stagedBuilderEnvironment,
} from "./run-electron-builder.js";
import { WINDOWS_RELEASE_TARGETS } from "./windows-packaging-contract.mjs";

test("Linux release builds AppImage, Debian, and RPM artifacts together", () => {
	assert.deepEqual(resolveDefaultTargets("linux"), LINUX_RELEASE_TARGETS);
	assert.notEqual(resolveDefaultTargets("linux"), LINUX_RELEASE_TARGETS);
	assert.match(LINUX_PACKAGE_METADATA.author.email, /@/);
	assert.match(LINUX_PACKAGE_METADATA.maintainer, /<.+@.+>/);
	assert.match(LINUX_PACKAGE_METADATA.homepage, /^https:\/\//);
});

test("暂存目录打包不继承工作区包管理器，且不修改调用者环境", () => {
	const parent = { npm_execpath: "C:/Tools/pnpm.exe", npm_config_user_agent: "pnpm/12.29.0", PATH: "node-tools", PI_SQUARE_BUILD_ENV: "test" };
	assert.deepEqual(stagedBuilderEnvironment(parent), { CSC_IDENTITY_AUTO_DISCOVERY: "false", PATH: "node-tools", PI_SQUARE_BUILD_ENV: "test" });
	assert.equal(parent.npm_execpath, "C:/Tools/pnpm.exe");
	assert.equal(parent.npm_config_user_agent, "pnpm/12.29.0");
});

test("staged builds reject automatic signing, publishing, injected targets and foreign identities", () => {
	assert.equal(resolveElectronBuilderPublishMode(undefined), "never");
	assert.throws(() => resolveElectronBuilderPublishMode("always"), /not authorized/);
	assert.throws(() => stagedBuilderEnvironment({ WIN_CSC_LINK: "mock" }), /not authorized/);
	const { macSigning, updateConfig } = validateDesktopBuildEnvironment({ env: {}, platform: "darwin", arch: "arm64" });
	const config = { appId: "dev.pi-square.desktop", productName: "pi-square", executableName: "pi-square", ...resolveMacPackagingConfig(macSigning, updateConfig) };
	assert.equal(config.mac.identity, null);
	assert.equal(config.mac.notarize, false);
	assert.equal(config.publish, null);
	assert.equal(config.dmg.writeUpdateInfo, false);
	assert.equal(config.includeRepairHelper, false);
	const request = { config, platform: "mac", targets: [] };
	assert.deepEqual(resolveElectronBuilderArtifactOptions(request), { targets: ["dmg", "zip"], publishMode: "never" });
	for (const override of [{ appId: "foreign" }, { publish: [] }, { mac: { identity: "-" } }, { win: { signtoolOptions: {} } }]) {
		assert.throws(() => resolveElectronBuilderArtifactOptions({ ...request, config: { ...config, ...override } }), /unsigned/);
	}
	assert.throws(() => resolveElectronBuilderArtifactOptions({ ...request, targets: ["--publish=always"] }), /unsigned/);
	assert.throws(() => resolveMacPackagingConfig({ mode: "developer-id" }, null), /unsigned/);
});

test("Windows release builds Inno, MSI, and ZIP without exposing Inno to electron-builder", () => {
	assert.deepEqual(resolveDefaultTargets("win"), WINDOWS_RELEASE_TARGETS);
	assert.deepEqual(resolveElectronBuilderTargets("win", WINDOWS_RELEASE_TARGETS), {
		targets: ["dir", "msi", "zip"],
		usesInno: true,
	});
	assert.throws(
		() => resolveElectronBuilderTargets("linux", ["inno"]),
		/The inno target requires a Windows build/,
	);
});

test("package scripts can build every Linux format independently", async () => {
	const packageJson = JSON.parse(await readFile(join(import.meta.dirname, "../package.json"), "utf8"));
	const scripts = packageJson.scripts;
	const expectedTargets = {
		"package:linux:appimage": "AppImage",
		"package:linux:deb": "deb",
		"package:linux:rpm": "rpm",
		"package:linux:tar.gz": "tar.gz",
	};

	assert.match(scripts["package:linux"], /--platform linux$/);
	assert.equal(scripts["dist:linux"], "pnpm run package:linux");
	assert.equal(scripts["package:linux:test"], "cross-env PI_SQUARE_BUILD_ENV=test pnpm run package:linux");
	for (const [scriptName, target] of Object.entries(expectedTargets)) {
		assert.match(scripts[scriptName], new RegExp(`--platform linux --target ${target}$`));
		assert.equal(scripts[`dist:${scriptName.slice("package:".length)}`], `pnpm run ${scriptName}`);
		assert.equal(
			scripts[`${scriptName}:test`],
			`cross-env PI_SQUARE_BUILD_ENV=test pnpm run ${scriptName}`,
		);
	}
});

test("package scripts can build every Windows format independently", async () => {
	const packageJson = JSON.parse(await readFile(join(import.meta.dirname, "../package.json"), "utf8"));
	const scripts = packageJson.scripts;
	const expectedTargets = {
		"package:win:inno": "inno",
		"package:win:msi": "msi",
		"package:win:portable": "portable",
		"package:win:zip": "zip",
	};

	assert.match(scripts["package:win"], /--platform win$/);
	assert.equal(scripts["dist:win"], "pnpm run package:win");
	assert.equal(scripts["package:win:test"], "cross-env PI_SQUARE_BUILD_ENV=test pnpm run package:win");
	for (const [scriptName, target] of Object.entries(expectedTargets)) {
		assert.match(scripts[scriptName], new RegExp(`--platform win --target ${target}$`));
		assert.equal(scripts[`dist:${scriptName.slice("package:".length)}`], `pnpm run ${scriptName}`);
		assert.equal(
			scripts[`${scriptName}:test`],
			target === "inno"
				? "cross-env PI_SQUARE_BUILD_ENV=test PI_SQUARE_VENDOR_PLATFORM=win32-x64 node scripts/run-inno-qa.mjs"
				: `cross-env PI_SQUARE_BUILD_ENV=test pnpm run ${scriptName}`,
		);
	}
	assert.equal(scripts["dist:win:inno:test"], "pnpm run package:win:inno:test");
	assert.equal(scripts["dist:win:test"], "pnpm run package:win:test");
});
