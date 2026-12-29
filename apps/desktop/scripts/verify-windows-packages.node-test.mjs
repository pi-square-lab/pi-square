import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import AdmZip from "adm-zip";
import { windowsSupplementalArtifactNames } from "./windows-packaging-contract.mjs";
import {
	extractZip,
	readExpectedWindowsVersion,
	verifyExtractedWindowsLayout,
} from "./verify-windows-packages.mjs";

async function createLayout(root, version, { withUpdaterConfig = false } = {}) {
	const versionDir = join(root, "versions", version);
	await mkdir(join(versionDir, "resources"), { recursive: true });
	await Promise.all([
		writeFile(join(root, "pi-square.exe"), "launcher"),
		writeFile(join(root, "current.json"), `${JSON.stringify({ product: "pi-square", version })}\n`),
		writeFile(join(versionDir, "pi-square.exe"), "application"),
		writeFile(join(versionDir, "resources", "app.asar"), "archive"),
		...(withUpdaterConfig ? [writeFile(join(versionDir, "resources", "app-update.yml"), "provider: generic\n")] : []),
	]);
}

test("Windows supplemental package names are stable and versioned", () => {
	assert.deepEqual(windowsSupplementalArtifactNames("1.2.3"), [
		"pi-square-1.2.3-win-x64.msi",
		"pi-square-1.2.3-win-x64.zip",
	]);
});

test(
	"Windows ZIP verification handles absolute drive paths with spaces without relying on PATH",
	{ skip: process.platform !== "win32" },
	async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-square windows zip-"));
		const originalPath = process.env.PATH;
		try {
			const source = join(root, "package");
			const destination = join(root, "extracted files");
			const archive = join(root, "pi-square build.zip");
			await createLayout(source, "1.2.3");
			await mkdir(destination);
			const zip = new AdmZip();
			zip.addLocalFolder(source);
			zip.writeZip(archive);
			process.env.PATH = root;
			await extractZip(archive, destination);
			assert.equal(await verifyExtractedWindowsLayout(destination, "1.2.3"), destination);
		} finally {
			if (originalPath === undefined) delete process.env.PATH;
			else process.env.PATH = originalPath;
			await rm(root, { recursive: true, force: true });
		}
	},
);

test("Windows package inspection accepts the versioned launcher layout at any extraction depth", async () => {
	const root = await mkdtemp(join(tmpdir(), "pi-square-windows-package-layout-"));
	try {
		const layoutRoot = join(root, "Program Files", "pi-square");
		await createLayout(layoutRoot, "1.2.3");
		assert.equal(await verifyExtractedWindowsLayout(root, "1.2.3"), layoutRoot);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("Windows package inspection rejects an incomplete or wrong-version layout", async () => {
	const root = await mkdtemp(join(tmpdir(), "pi-square-windows-package-layout-"));
	try {
		await createLayout(root, "1.2.2");
		await assert.rejects(
			() => verifyExtractedWindowsLayout(root, "1.2.3"),
			/expected one complete 1\.2\.3 layout/,
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("Windows package inspection rejects an unauthorized embedded update channel", async () => {
	const root = await mkdtemp(join(tmpdir(), "pi-square-windows-package-layout-"));
	try {
		await createLayout(root, "1.2.3", { withUpdaterConfig: true });
		await assert.rejects(
			() => verifyExtractedWindowsLayout(root, "1.2.3"),
			/expected one complete 1\.2\.3 layout/,
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("Windows package verification uses the Inno update manifest version", async () => {
	const releaseDir = await mkdtemp(join(tmpdir(), "pi-square-windows-packages-"));
	try {
		await writeFile(join(releaseDir, "latest.yml"), "version: 9.8.7\n");
		assert.equal(await readExpectedWindowsVersion(releaseDir), "9.8.7");
	} finally {
		await rm(releaseDir, { recursive: true, force: true });
	}
});
