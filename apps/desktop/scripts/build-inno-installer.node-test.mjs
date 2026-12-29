import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { NtExecutable } from "resedit";
import {
	assertAppUpdateConfig,
	buildWindowsUpdateMetadata,
	unpackedDirectory,
	writeInnoVerificationManifest,
} from "./build-inno-installer.mjs";
import { verifyWindowsExecutableBranding } from "./windows-executable-branding.mjs";
import {
	OVERLAY_FORMAT_VERSION,
	OVERLAY_HEADER_SIZE,
	OVERLAY_MAGIC,
	PI_SQUARE_WINDOWS_APP_ID,
	brandInstallerExecutable,
	buildWindowsInstallerShell,
	encodeOverlayHeader,
	packInstallerWithOverlay,
} from "./windows-installer-shell.mjs";
import { windowsSupplementalArtifactNames } from "./windows-packaging-contract.mjs";

test("refuses to build an installer whose packed version contains an unauthorized updater config", async () => {
	const sourceDir = await mkdtemp(join(tmpdir(), "pi-square-inno-test-"));
	const version = "0.5.42";
	const resourcesDir = join(sourceDir, "versions", version, "resources");
	await mkdir(resourcesDir, { recursive: true });

	try {
		assert.doesNotThrow(() => assertAppUpdateConfig(sourceDir, version, null));
		assert.throws(() => assertAppUpdateConfig(sourceDir, version, { provider: "generic" }), /not authorized/);
		await writeFile(join(resourcesDir, "app-update.yml"), "provider: generic\n", "utf8");
		assert.throws(() => assertAppUpdateConfig(sourceDir, version, null), /not authorized/);
	} finally {
		await rm(sourceDir, { recursive: true, force: true });
	}
});

test("writes a stable versioned file manifest for pre-publish verification", async () => {
	const sourceDir = await mkdtemp(join(tmpdir(), "pi-square-inno-test-"));
	const manifestPath = join(sourceDir, "installer.files.json");
	const versionDir = join(sourceDir, "version");
	await mkdir(join(versionDir, "resources"), { recursive: true });
	await Promise.all([
		writeFile(join(versionDir, "pi-square.exe"), "exe"),
		writeFile(join(versionDir, "resources", "app.asar"), "asar"),
	]);

	try {
		await writeInnoVerificationManifest(versionDir, manifestPath, "1.2.3");
		assert.deepEqual(JSON.parse(await readFile(manifestPath, "utf8")), {
			version: "1.2.3",
			files: [
				{ path: "pi-square.exe", size: 3 },
				{ path: "resources/app.asar", size: 4 },
			],
		});
	} finally {
		await rm(sourceDir, { recursive: true, force: true });
	}
});

test("maps each Windows architecture to the electron-builder unpacked directory", () => {
	assert.equal(unpackedDirectory("x64", "release"), join("release", "win-unpacked"));
	assert.equal(unpackedDirectory("arm64", "release"), join("release", "win-arm64-unpacked"));
	assert.throws(() => unpackedDirectory("ia32", "release"), /unsupported Windows architecture: ia32/);
});

test("names supplemental Windows packages per architecture", () => {
	assert.deepEqual(windowsSupplementalArtifactNames("1.2.3"), ["pi-square-1.2.3-win-x64.msi", "pi-square-1.2.3-win-x64.zip"]);
	assert.deepEqual(windowsSupplementalArtifactNames("1.2.3", "arm64"), [
		"pi-square-1.2.3-win-arm64.msi",
		"pi-square-1.2.3-win-arm64.zip",
	]);
});

test("records the built Windows platform tag in latest.yml metadata", () => {
	const metadata = buildWindowsUpdateMetadata({
		version: "1.2.3",
		arch: "x64",
		fileName: "pi-square-1.2.3-win-x64.exe",
		sha512: "abc",
		size: 123,
		releaseDate: "2026-12-07T00:00:00.000Z",
	});
	assert.deepEqual(metadata.platforms, ["win32-x64"]);
	assert.equal(metadata.path, "pi-square-1.2.3-win-x64.exe");
	assert.deepEqual(metadata.files, [{ url: "pi-square-1.2.3-win-x64.exe", sha512: "abc", size: 123 }]);
});

test("requires a fresh per-user QA target and rejects reparse points before writing", async () => {
	const installerScript = await readFile(join(import.meta.dirname, "..", "build", "installer.iss"), "utf8");
	assert.match(installerScript, /^PrivilegesRequired=lowest\r?$/m);
	assert.match(installerScript, /^RedirectionGuard=yes\r?$/m);
	assert.match(installerScript, /^CloseApplications=no\r?$/m);
	assert.match(installerScript, /function PrepareToInstall[\s\S]*IsFreshTarget\(ExpandConstant\('\{app\}'\)\)/);
	assert.match(installerScript, /FILE_ATTRIBUTE_REPARSE_POINT/);
	assert.match(installerScript, /CompareText\(Target, ExpandConstant\('\{localappdata\}\\Programs\\pi-square'\)\)/);
	assert.match(installerScript, /^DisableDirPage=yes\r?$/m);
});

test("uses a pi-square-exclusive Inno AppId synced across installer.iss, Go shell, and packager", async () => {
	const installerScript = await readFile(join(import.meta.dirname, "..", "build", "installer.iss"), "utf8");
	const goVersionFile = await readFile(
		join(import.meta.dirname, "..", "native", "windows-installer", "version.go"),
		"utf8",
	);

	// Must never reuse the legacy open-vetta AppId.
	assert.doesNotMatch(installerScript, /A2B92798-AB76-4F6B-A9B9-C252DBCB617C/i);
	assert.doesNotMatch(goVersionFile, /A2B92798-AB76-4F6B-A9B9-C252DBCB617C/i);

	// Inno Setup escapes the leading '{' as '{{'.
	assert.ok(
		installerScript.includes(`AppId={${PI_SQUARE_WINDOWS_APP_ID}`),
		`installer.iss AppId must match ${PI_SQUARE_WINDOWS_APP_ID}`,
	);
	assert.ok(
		goVersionFile.includes(`qaAppID = "${PI_SQUARE_WINDOWS_APP_ID}"`) && /\bappID\s*=\s*qaAppID\b/.test(goVersionFile),
		`version.go appID must match ${PI_SQUARE_WINDOWS_APP_ID}`,
	);
});

test("QA installer never writes bootstrap pointers, migrates or seeds an update store", async () => {
	const installerScript = await readFile(join(import.meta.dirname, "..", "build", "installer.iss"), "utf8");
	assert.doesNotMatch(installerScript, /home-pointer|SeedUpdaterDifferentialCache|GetUpdateVersionDirectory|UninstallDelete/i);
	assert.match(installerScript, /UsePreviousAppDir=no/);
	assert.doesNotMatch(installerScript, /3C18E870-2D54-4C2B-A7A6-3E4BD15F37EB/i);
});

test("does not ship the legacy WebView2 installer or its dependencies", async () => {
	const dir = join(import.meta.dirname, "..", "native", "windows-installer");
	assert.doesNotMatch(await readFile(join(dir, "go.mod"), "utf8"), /webview/i);
	await assert.rejects(readFile(join(dir, "ui", "index.html")), { code: "ENOENT" });
});

test("brands a Windows installer shell executable and packs a verified PE overlay", async () => {
	const workDir = await mkdtemp(join(tmpdir(), "pi-square-shell-pack-test-"));
	try {
		const stubPath = join(workDir, "stub.exe");
		const payloadPath = join(workDir, "inner-inno.exe");
		const outputPath = join(workDir, "pi-square-0.1.1-win-x64.exe");

		const emptyExe = NtExecutable.createEmpty(false, false);
		await writeFile(stubPath, Buffer.from(emptyExe.generate()));
		await brandInstallerExecutable({
			executablePath: stubPath,
			version: "0.1.1",
			arch: "x64",
		});
		await verifyWindowsExecutableBranding(stubPath);

		const stubBytes = await readFile(stubPath);
		const payloadBytes = Buffer.from("synthetic-inno-setup-payload-bytes".repeat(128));
		await writeFile(payloadPath, payloadBytes);

		const result = await packInstallerWithOverlay({
			stubPath,
			payloadPath,
			outputPath,
		});
		const packed = await readFile(outputPath);
		const expectedDigest = createHash("sha256").update(payloadBytes).digest();

		assert.equal(result.payloadSize, payloadBytes.length);
		assert.equal(result.payloadSha256, expectedDigest.toString("hex"));
		assert.equal(result.totalSize, stubBytes.length + OVERLAY_HEADER_SIZE + payloadBytes.length);
		assert.equal(packed.length, result.totalSize);

		const header = packed.subarray(stubBytes.length, stubBytes.length + OVERLAY_HEADER_SIZE);
		assert.equal(header.subarray(0, 16).toString("ascii"), OVERLAY_MAGIC);
		assert.equal(header.readUInt32LE(16), OVERLAY_FORMAT_VERSION);
		assert.equal(Number(header.readBigUInt64LE(24)), payloadBytes.length);
		assert.ok(header.subarray(32, 64).equals(expectedDigest));
		assert.ok(packed.subarray(stubBytes.length + OVERLAY_HEADER_SIZE).equals(payloadBytes));

		assert.throws(() => encodeOverlayHeader(0, expectedDigest), /invalid payload size/);
		assert.throws(() => encodeOverlayHeader(10, Buffer.alloc(16)), /32 bytes/);
	} finally {
		await rm(workDir, { recursive: true, force: true });
	}
});

test(
	"QA shell preserves branding, extracts synthetic overlay and refuses update args",
	{ skip: process.platform !== "win32" },
	async () => {
		const arch = process.arch === "arm64" ? "arm64" : "x64";
		const goArch = arch === "arm64" ? "arm64" : "amd64";
		const workDir = await mkdtemp(join(tmpdir(), "pi-square-shell-e2e-"));
		try {
			const payloadSrcDir = join(workDir, "payload-src");
			await mkdir(payloadSrcDir, { recursive: true });
			await writeFile(
				join(payloadSrcDir, "go.mod"),
				"module fake-inno-payload\n\ngo 1.25.3\n",
				"utf8",
			);
			await writeFile(
				join(payloadSrcDir, "main.go"),
				[
					"package main",
					"import (",
					'	"encoding/json"',
					'	"os"',
					")",
					"func main() {",
					'	outPath := os.Getenv("PI_SQUARE_QA_RESULT")',
					'	if outPath == "" { os.Exit(2) }',
					"	data, err := json.Marshal(os.Args[1:])",
					"	if err != nil { os.Exit(3) }",
					"	if err := os.WriteFile(outPath, data, 0o600); err != nil { os.Exit(4) }",
					"}",
					"",
				].join("\n"),
				"utf8",
			);

			const innerPayloadPath = join(workDir, "fake-inno.exe");
			execFileSync("go.exe", ["build", "-o", innerPayloadPath, "."], {
				cwd: payloadSrcDir,
				env: { ...process.env, CGO_ENABLED: "0", GOOS: "windows", GOARCH: goArch },
				stdio: "inherit",
			});

			const stubPath = join(workDir, "shell-stub.exe");
			const packedPath = join(workDir, `pi-square-0.1.1-win-${arch}.exe`);
			buildWindowsInstallerShell({ arch, version: "0.1.1", outputPath: stubPath });
			await brandInstallerExecutable({ executablePath: stubPath, version: "0.1.1", arch });
			await verifyWindowsExecutableBranding(stubPath);
			await packInstallerWithOverlay({
				stubPath,
				payloadPath: innerPayloadPath,
				outputPath: packedPath,
			});

			const silentOut = join(workDir, "silent-args.json");
			const options = { windowsHide: true, env: { ...process.env, PI_SQUARE_QA_RESULT: silentOut } };
			execFileSync(packedPath, ["/VERYSILENT"], options);
			assert.deepEqual(JSON.parse(await readFile(silentOut, "utf8")), ["/VERYSILENT"]);
			for (const arg of ["/PI_SQUARE_UPDATE=true", "/TENGENUPDATE=true", "/DIR=invalid", "/LOADINF=invalid", "/OUT=invalid"]) {
				assert.throws(() => execFileSync(packedPath, ["/VERYSILENT", arg], options), { status: 2 });
			}
		} finally {
			await rm(workDir, { recursive: true, force: true });
		}
	},
);
