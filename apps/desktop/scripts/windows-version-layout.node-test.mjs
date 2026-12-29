import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { coexistConfig, testUpgradeCode } from "./windows-coexist.mjs";
import { applyWindowsVersionLayout, createWindowsVersionLayout, validateLayoutVersion } from "./windows-version-layout.mjs";

test("createWindowsVersionLayout keeps launcher, pointer, and NSIS compatibility directory at root", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "pi-square-version-layout-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	await mkdir(join(directory, "resources"), { recursive: true });
	await writeFile(join(directory, "pi-square.exe"), "electron");
	await writeFile(join(directory, "resources", "app.asar"), "asar");
	const launcherPath = join(directory, "pi-square-launcher.exe");
	await writeFile(launcherPath, "launcher");

	await createWindowsVersionLayout(directory, "1.2.3", launcherPath);

	assert.equal(await readFile(join(directory, "pi-square.exe"), "utf8"), "launcher");
	assert.equal(await readFile(join(directory, "versions", "1.2.3", "pi-square.exe"), "utf8"), "electron");
	assert.equal((await stat(join(directory, "resources"))).isDirectory(), true);
	assert.deepEqual(JSON.parse(await readFile(join(directory, "current.json"), "utf8")), { product: "pi-square", version: "1.2.3" });
});

test("the packaged Electron executable is branded, not only the launcher", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "pi-square-version-layout-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	await writeFile(join(directory, "pi-square.exe"), "electron");
	const launcherPath = join(directory, "pi-square-launcher.exe");
	await writeFile(launcherPath, "launcher");
	const context = {
		appOutDir: directory,
		outDir: directory,
		arch: 1,
		packager: {
			appInfo: { version: "1.2.3", id: "dev.pi-square.desktop", productFilename: "pi-square" },
			config: { publish: null },
			platformSpecificBuildOptions: {},
			async signAndEditResources(file) {
				await writeFile(file, `branded ${await readFile(file, "utf8")}`);
			},
		},
	};

	await applyWindowsVersionLayout(context, launcherPath);

	assert.equal(await readFile(join(directory, "versions", "1.2.3", "pi-square.exe"), "utf8"), "branded electron");
	// electron-builder brands the root executable itself once afterPack returns.
	assert.equal(await readFile(join(directory, "pi-square.exe"), "utf8"), "launcher");
});

function createPackContext(directory, publish) {
	return {
		appOutDir: directory,
		outDir: directory,
		arch: 1,
		packager: {
			appInfo: { version: "1.2.3", id: "dev.pi-square.desktop", productFilename: "pi-square" },
			config: publish === undefined ? {} : { publish },
			platformSpecificBuildOptions: {},
			async signAndEditResources() {},
		},
	};
}

async function createPackedOutput() {
	const directory = await mkdtemp(join(tmpdir(), "pi-square-version-layout-"));
	await mkdir(join(directory, "resources"), { recursive: true });
	await writeFile(join(directory, "pi-square.exe"), "electron");
	await writeFile(join(directory, "resources", "app.asar"), "asar");
	const launcherPath = join(directory, "pi-square-launcher.exe");
	await writeFile(launcherPath, "launcher");
	return { directory, launcherPath };
}

test("rejects a staged update channel before moving files", async () => {
	const { directory, launcherPath } = await createPackedOutput();
	try {
		const context = createPackContext(directory, [{ provider: "github" }]);
		await assert.rejects(applyWindowsVersionLayout(context, launcherPath), /Invalid pi-square/);
		assert.equal(await readFile(join(directory, "pi-square.exe"), "utf8"), "electron");
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("a build without an update source ships no updater config", async () => {
	const { directory, launcherPath } = await createPackedOutput();
	try {
		await applyWindowsVersionLayout(createPackContext(directory, null), launcherPath);

		await assert.rejects(
			() => stat(join(directory, "versions", "1.2.3", "resources", "app-update.yml")),
			{ code: "ENOENT" },
		);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("local MSI and normal packaging use one independent upgrade family", async () => {
	const original = { appId: "dev.pi-square.desktop", asar: true, publish: null };
	const config = coexistConfig(original, "0.1.14");
	assert.equal(config.extraMetadata.name, "pi-square");
	assert.equal(config.productName, "pi-square");
	assert.equal(config.executableName, "pi-square");
	assert.equal(config.publish, null);
	assert.deepEqual(config.fileAssociations, []);
	assert.deepEqual(config.win.target, ["msi"]);
	assert.equal(config.msi.upgradeCode, "7F2AB559-086C-4C5B-9C41-2456ED39BCC8");
	assert.equal(coexistConfig(original, "0.1.13").msi.upgradeCode, testUpgradeCode);
	assert.ok((await readFile(join(import.meta.dirname, "prepare-pack.js"), "utf8")).includes(testUpgradeCode));
	assert.throws(() => coexistConfig(original, "../versions"));
	assert.throws(() => coexistConfig({ ...original, appId: "foreign" }, "0.1.14"));
	assert.throws(() => coexistConfig({ ...original, publish: [] }, "0.1.14"));
});

test("validateLayoutVersion rejects path traversal", () => {
	assert.throws(() => validateLayoutVersion("../1.2.3"), /invalid version/);
	assert.equal(validateLayoutVersion("1.2.3-beta.1"), "1.2.3-beta.1");
});
