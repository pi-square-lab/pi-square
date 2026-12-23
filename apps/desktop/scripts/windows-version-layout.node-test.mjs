import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveUpdatePublishConfig } from "./resolve-update-publish-config.mjs";
import { coexistConfig, testUpgradeCode } from "./windows-coexist.mjs";
import { applyWindowsVersionLayout, createWindowsVersionLayout, validateLayoutVersion } from "./windows-version-layout.mjs";

test("createWindowsVersionLayout keeps launcher, pointer, and NSIS compatibility directory at root", async () => {
	const directory = await mkdtemp(join(tmpdir(), "tengen-version-layout-"));
	await mkdir(join(directory, "resources"), { recursive: true });
	await writeFile(join(directory, "Tengen.exe"), "electron");
	await writeFile(join(directory, "resources", "app.asar"), "asar");
	const launcherPath = join(directory, "TengenLauncher.exe");
	await writeFile(launcherPath, "launcher");

	await createWindowsVersionLayout(directory, "1.2.3", launcherPath);

	assert.equal(await readFile(join(directory, "Tengen.exe"), "utf8"), "launcher");
	assert.equal(await readFile(join(directory, "versions", "1.2.3", "Tengen.exe"), "utf8"), "electron");
	assert.equal((await stat(join(directory, "resources"))).isDirectory(), true);
	assert.deepEqual(JSON.parse(await readFile(join(directory, "current.json"), "utf8")), { version: "1.2.3" });
});

test("the packaged Electron executable is branded, not only the launcher", async () => {
	const directory = await mkdtemp(join(tmpdir(), "tengen-version-layout-"));
	await writeFile(join(directory, "Tengen.exe"), "electron");
	const launcherPath = join(directory, "TengenLauncher.exe");
	await writeFile(launcherPath, "launcher");
	const context = {
		appOutDir: directory,
		outDir: directory,
		arch: 1,
		packager: {
			appInfo: { version: "1.2.3" },
			platformSpecificBuildOptions: {},
			async signAndEditResources(file) {
				await writeFile(file, `branded ${await readFile(file, "utf8")}`);
			},
		},
	};

	await applyWindowsVersionLayout(context, launcherPath);

	assert.equal(await readFile(join(directory, "versions", "1.2.3", "Tengen.exe"), "utf8"), "branded electron");
	// electron-builder brands the root executable itself once afterPack returns.
	assert.equal(await readFile(join(directory, "Tengen.exe"), "utf8"), "launcher");
});

function createPackContext(directory, publish) {
	return {
		appOutDir: directory,
		outDir: directory,
		arch: 1,
		packager: {
			appInfo: { version: "1.2.3" },
			config: publish === undefined ? {} : { publish },
			platformSpecificBuildOptions: {},
			async signAndEditResources() {},
		},
	};
}

async function createPackedOutput() {
	const directory = await mkdtemp(join(tmpdir(), "tengen-version-layout-"));
	await mkdir(join(directory, "resources"), { recursive: true });
	await writeFile(join(directory, "Tengen.exe"), "electron");
	await writeFile(join(directory, "resources", "app.asar"), "asar");
	const launcherPath = join(directory, "TengenLauncher.exe");
	await writeFile(launcherPath, "launcher");
	return { directory, launcherPath };
}

// electron-builder only writes app-update.yml for NSIS/AppX, so the MSI and ZIP built from
// this same directory shipped without it and every update check failed with ENOENT.
test("the version directory carries the updater config every Windows package is built from", async () => {
	const { directory, launcherPath } = await createPackedOutput();
	try {
		const publishConfig = resolveUpdatePublishConfig({
			TENGEN_UPDATE_PROVIDER: "generic",
			TENGEN_UPDATE_URL: "https://releases.tengen.dev/desktop/test",
		});
		await applyWindowsVersionLayout(createPackContext(directory, [publishConfig]), launcherPath);

		const config = await readFile(join(directory, "versions", "1.2.3", "resources", "app-update.yml"), "utf8");
		assert.match(config, /provider: generic/);
		assert.match(config, /url: https:\/\/releases\.tengen\.dev\/desktop\/test/);
		assert.match(config, /useMultipleRangeRequest: true/);
		assert.match(config, /updaterCacheDirName: tengen-updater/);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("a build without an update source ships no updater config", async () => {
	const { directory, launcherPath } = await createPackedOutput();
	try {
		await applyWindowsVersionLayout(createPackContext(directory), launcherPath);

		await assert.rejects(
			() => stat(join(directory, "versions", "1.2.3", "resources", "app-update.yml")),
			{ code: "ENOENT" },
		);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("tengen2 uses independent MSI identity and both executables without inheriting system integration", async () => {
	const original = {
		appId: "com.tengen.desktop", asar: true, publish: [{ provider: "github" }],
		protocols: [{ schemes: ["tengen"] }], fileAssociations: [{ ext: "tengenpkg" }],
		win: { target: "nsis" }, msi: { runAfterFinish: true, perMachine: true },
	};
	const config = coexistConfig(original, "0.1.14");
	assert.equal(config.appId, "com.tengen2.desktop");
	assert.equal(config.extraMetadata.name, "tengen2");
	assert.equal(config.productName, "tengen2");
	assert.equal(config.executableName, "tengen2");
	assert.equal(config.publish, null);
	assert.deepEqual(config.protocols, []);
	assert.deepEqual(config.fileAssociations, []);
	assert.deepEqual(config.win.target, ["msi"]);
	assert.deepEqual(config.msi, { upgradeCode: "3E25AF48-77B4-4AE7-BD21-66C24ED053C4", perMachine: false, createDesktopShortcut: false, createStartMenuShortcut: false, runAfterFinish: false });
	assert.equal(coexistConfig(original, "0.1.13").msi.upgradeCode, testUpgradeCode);
	assert.equal(original.appId, "com.tengen.desktop");
	assert.throws(() => coexistConfig(original, "../versions"));
	const directory = await mkdtemp(join(tmpdir(), "tengen2-layout-"));
	try {
		const launcher = join(directory, "TengenLauncher.exe");
		await writeFile(launcher, "launcher");
		await writeFile(join(directory, "tengen2.exe"), "electron");
		const cli = join("resources", "cli-app", "bin", "win32-x64", "tengen.exe");
		await mkdir(join(directory, cli, ".."), { recursive: true });
		await writeFile(join(directory, cli), "production CLI");
		const context = createPackContext(directory, null);
		Object.assign(context.packager.appInfo, { id: config.appId, productFilename: config.productName });
		context.packager.signAndEditResources = async (file, _arch, _out, name) => {
			assert.equal(name, "tengen2");
			assert.equal(await readFile(file, "utf8"), "electron");
		};
		await assert.rejects(applyWindowsVersionLayout({ ...context, packager: { ...context.packager, config: original } }, launcher), /Invalid Windows coexist/);
		await applyWindowsVersionLayout(context, launcher);
		assert.equal(await readFile(join(directory, "tengen2.exe"), "utf8"), "launcher");
		await assert.rejects(stat(join(directory, "Tengen.exe")), { code: "ENOENT" });
		await assert.rejects(stat(join(directory, "versions", "1.2.3", cli)), { code: "ENOENT" });
		await assert.rejects(stat(join(directory, "versions", "1.2.3", "resources", "app-update.yml")), { code: "ENOENT" });
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("validateLayoutVersion rejects path traversal", () => {
	assert.throws(() => validateLayoutVersion("../1.2.3"), /invalid version/);
	assert.equal(validateLayoutVersion("1.2.3-beta.1"), "1.2.3-beta.1");
});
