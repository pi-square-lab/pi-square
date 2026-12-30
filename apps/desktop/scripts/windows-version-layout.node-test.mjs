import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { coexistConfig, testUpgradeCode } from "./windows-coexist.mjs";
import { checkMsiRegistration, inspectMsiMetadata } from "./windows-msi-audit.mjs";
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

test("QA MSI uses canonical versions representable by Windows Installer", () => {
	const staged = { appId: "dev.pi-square.desktop", asar: true, publish: null };
	assert.equal(coexistConfig(staged, "255.255.65535").extraMetadata.version, "255.255.65535");
	for (const version of ["256.0.0", "0.256.0", "0.0.65536", "0.01.14", "1.2.3.4", "1.2.3-beta", "1.2.3\n"]) {
		assert.throws(() => coexistConfig(staged, version), /MSI version/, version);
	}
});

function qaMetadata() {
	const UpgradeCode = `{${testUpgradeCode}}`;
	return {
		template: "x64;1033", packageCode: "{AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA}", tables: ["Property", "Upgrade"],
		properties: {
			ProductName: "pi-square", ProductCode: "{BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB}", ProductVersion: "0.1.9.0",
			UpgradeCode, ALLUSERS: "2", MSIINSTALLPERUSER: "1",
		},
		sequence: { FindRelatedProducts: 25, LaunchConditions: 100, InstallInitialize: 1500, RemoveExistingProducts: 1501, InstallFinalize: 6600 },
		conditions: ["NOT WIX_DOWNGRADE_DETECTED"], cabinets: ["#cab1.cab"],
		files: ["pi-square.exe", "pi-square.exe", "current.json", "app.asar", "pi-square-command-runner.exe",
			"pi-square-windows-sandbox-host.exe", "pi-square-windows-sandbox-setup.exe"],
		upgrades: [
			{ UpgradeCode, VersionMax: "0.1.9", Attributes: "513", ActionProperty: "WIX_UPGRADE_DETECTED" },
			{ UpgradeCode, VersionMin: "0.1.9", Attributes: "2", ActionProperty: "WIX_DOWNGRADE_DETECTED" },
		],
	};
}

test("QA MSI inspection rejects mixed families, system changes and removal outside rollback", () => {
	for (const change of [
		(data) => { data.template = "Intel;1033"; },
		(data) => { data.properties.ProductName = "Tengen"; },
		(data) => { data.properties.ALLUSERS = "1"; },
		(data) => { data.properties.DISABLEROLLBACK = "1"; },
		(data) => { data.upgrades[0].UpgradeCode = "foreign"; },
		(data) => { data.upgrades[1].Attributes = "0"; },
		(data) => { data.upgrades[0].VersionMax = "0.1.8"; },
		(data) => { data.tables.push("CustomAction"); },
		(data) => { data.tables.push("Registry"); },
		(data) => { data.files.pop(); },
		(data) => { data.files.push("app-update.yml"); },
		(data) => { data.cabinets = ["external.cab"]; },
		(data) => { data.conditions = []; },
		(data) => { data.sequence.RemoveExistingProducts = 1401; },
		(data) => { data.sequence.RemoveExistingProducts = 6601; },
	]) {
		const data = qaMetadata();
		change(data);
		assert.throws(() => inspectMsiMetadata(data), /MSI/);
	}
});

test("registration checks distinguish the original version, replacement and remaining products", () => {
	const a = inspectMsiMetadata(qaMetadata());
	const b = { version: "0.1.10", productCode: "{CCCCCCCC-CCCC-CCCC-CCCC-CCCCCCCCCCCC}", packageCode: "{DDDDDDDD-DDDD-DDDD-DDDD-DDDDDDDDDDDD}" };
	const installed = ({ version, productCode }) => ({ name: "pi-square", version: `${version}.0`, code: productCode, state: 5 });
	const check = (stage, products) => checkMsiRegistration(stage, a, b, products);
	check("before", []);
	check("baseline", [installed(a)]);
	assert.throws(() => check("candidate", [installed(a)]), /registration/);
	assert.throws(() => check("baseline", []), /registration/);
	assert.throws(() => check("baseline", [{ ...installed(a), state: 1 }]), /registration/);
	assert.throws(() => check("baseline", [installed(b)]), /registration/);
	check("candidate", [installed(b)]);
	assert.throws(() => check("candidate", [installed(a), installed(b)]), /registration/);
	assert.throws(() => check("removed", [installed(b)]), /registration/);
	check("removed", []);
	for (const other of [a, { ...b, productCode: a.productCode }, { ...b, packageCode: a.packageCode }, { ...b, version: "0.1.8" }])
		assert.throws(() => checkMsiRegistration("before", a, other, []), /distinct/);
});

test("Windows Installer inventory reports only the QA family", { skip: process.platform !== "win32" || process.arch !== "x64" }, () => {
	const script = join(import.meta.dirname, "windows-msi-audit.mjs");
	const result = JSON.parse(execFileSync(process.execPath, [script, "inventory"], { encoding: "utf8" }));
	assert.equal(result.family, `{${testUpgradeCode}}`);
	assert.match(result.engine, /^\d+\.\d+/);
	assert.ok(Array.isArray(result.products));
});

test("validateLayoutVersion rejects path traversal", () => {
	assert.throws(() => validateLayoutVersion("../1.2.3"), /invalid version/);
	assert.equal(validateLayoutVersion("1.2.3-beta.1"), "1.2.3-beta.1");
});
