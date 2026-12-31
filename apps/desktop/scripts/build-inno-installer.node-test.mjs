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
	compilerWorkPrefix,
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
import { WINDOWS_SANDBOX_BINARY_NAMES } from "./windows-sandbox-packaging.mjs";

test("ISCC keeps the 190-character versioned plugin path below MAX_PATH even with nested QA temp roots", () => {
	const workspace = "D:/checkout/desktop-windows-acceptance";
	const temp = join(workspace, ".tmp-qa", "g0-inno", "temp", "pi-square-inno-qa-ABCDEF");
	const prefix = compilerWorkPrefix(temp, workspace);
	assert.ok(join(`${prefix}ABCDEF`, "src", "x".repeat(190)).length < 260);
	assert.ok(compilerWorkPrefix("D:/tmp", workspace).startsWith(join("D:/tmp", ".tmp-")));
});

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

const build = join(import.meta.dirname, "..", "build");
const entry = await readFile(join(build, "installer.iss"), "utf8");
// Follow the actual includes, so an omitted module cannot pass by existing on disk.
const includes = new Map();
for (const [, file] of entry.matchAll(/^#include "([^"]+)"/gm)) {
	includes.set(file, await readFile(join(build, file.replaceAll("\\", "/")), "utf8"));
}
const script = entry.replace(/^#include "([^"]+)"/gm, (_, file) => includes.get(file));
const protocolScript = async () => script;

test("交互安装集中展示位置和选项，静默模式不改变默认位置", () => {
	for (const rule of [
		"PrivilegesRequired=lowest",
		"RedirectionGuard=yes",
		"CloseApplications=no",
		"RestartApplications=no",
		"DisableDirPage=no",
		"UsePreviousAppDir=no",
		"DisableReadyPage=yes",
		"UsePreviousTasks=no",
		"AllowNetworkDrive=no",
		"AllowUNCPath=no",
	])
		assert.ok(entry.split(/\r?\n/).includes(rule), rule);
	assert.match(script, /DirEdit\.OnChange := @RefreshSettings/);
	assert.match(script, /BrowseForFolder[\s\S]*AddBackslash\(Selected\) \+ 'pi-square'/);
	assert.match(script, /DirEdit\.Text := DefaultTarget/);
	assert.match(script, /WizardSilent and \(CompareText\(Target, DefaultTarget\) <> 0\)/);
	assert.match(script, /Filename: "\{app\}\\pi-square.exe";.*postinstall skipifsilent/);
	for (const key of ["DIR", "LOADINF", "PI_SQUARE_UPDATE", "TENGENUPDATE"])
		assert.ok(script.includes(`{param:${key}|}`));
});

test("先检查全部路径分量，再检查物理父目录、安装登记及空间，写入前独占新根", () => {
	assert.match(script, /function TargetError[\s\S]*ValidTargetName\(Target\)[\s\S]*CheckParents\(Target/);
	for (const guard of [
		"FILE_ATTRIBUTE_REPARSE_POINT",
		"GetDriveTypeW",
		"GetFinalPathNameByHandleW",
		"GetSpaceOnDisk64",
		"{#MaxRelativePath}",
		"{#RequiredMiB}",
		"UninstallKey",
		"sandbox-state",
		".pi-square-owner.json",
		"tengen",
	])
		assert.ok(script.includes(guard), guard);
	assert.match(script, /function PrepareToInstall[\s\S]*TargetError\(ExpandConstant\('\{app\}'\)/);
	assert.match(script, /ssInstall then[\s\S]*ReserveTarget/);
	assert.match(script, /procedure ReserveTarget[\s\S]*TargetError\([\s\S]*CreateDir\(Target\)/);
});

test("桌面和开始菜单独立主动勾选，不由任务记忆、静默安装或无图标模式开启", () => {
	assert.doesNotMatch(entry, /^\[Tasks\]|^Name: "\{(?:group|autodesktop|userdesktop|userprograms)\}/im);
	const links = entry.split(/\r?\n/).filter((line) => line.includes("AppUserModelID:"));
	assert.equal(links.length, 2);
	for (const [id, option] of [
		["desktop", "Desktop"],
		["start-menu", "StartMenu"],
	]) {
		const link = links.find((line) => line.includes(`{app}\\uninstall-inno\\${id}"`));
		assert.ok(link?.includes(`Check: Want${option}`));
		assert.ok(link.includes('Filename: "{app}\\pi-square.exe"'));
		assert.ok(script.includes(`${option}Option := ShortcutOption(`));
		assert.ok(script.includes(`Result := ShortcutsAllowed and ${option}Option.Checked`));
	}
	assert.match(script, /function ShortcutOption[\s\S]*Result.Checked := False/);
	assert.match(script, /not WizardSilent[\s\S]*not WizardForm.NoIconsCheck.Checked/);
	assert.match(script, /ssPostInstall[\s\S]*CommitTransaction\(PendingProtocol\)[\s\S]*PublishShortcuts/);
	assert.match(script, /usUninstall[\s\S]*RemoveOwnedShortcuts/);
	assert.match(script, /CREATE_NEW/);
	assert.match(script, /ShortcutIdentity[\s\S]*GetSHA256OfStream\(Stream\)/);
	assert.match(script, /ShortcutIdentity\(Handle, Path\) = Identity\) then\s*Result := DeleteOpenLink\(Handle\)/);
});

test("安装缺件或协议提交失败不能进入可启动的成功状态", () => {
	assert.match(entry, /^ChangesAssociations=yes$/m);
	assert.match(entry, /^Filename: .*postinstall skipifsilent; Check: InstallationReady$/m);
	assert.match(script, /function GetCustomSetupExitCode[\s\S]*not InstallationReady then Result := 10/);
	assert.match(script, /wpFinished[\s\S]*not InstallationReady[\s\S]*Incomplete/);
	assert.match(script, /procedure StageProtocol[\s\S]*not RequiredFilesPresent[\s\S]*CreateTransaction/);
	for (const name of WINDOWS_SANDBOX_BINARY_NAMES) assert.ok(script.includes(`HasPayloadFile(Sandbox + '${name}')`));
	assert.match(script, /ssPostInstall[\s\S]*CommitTransaction\(PendingProtocol\)[\s\S]*ProtocolCommitted := True/);
});

test("等价的环境路径也受保护，并拒绝同一产品现有 MSI 安装", () => {
	assert.ok(script.includes("StringChangeEx(Right, '/', '\\', True)"));
	assert.match(script, /AddBackslash\(ExpandFileName\(Right\)\)/);
	assert.match(script, /MsiEnumRelatedProductsW\('\{7F2AB559-086C-4C5B-9C41-2456ED39BCC8\}'/);
});

test("可见安装文案均有中英文且无悬空自定义消息", async () => {
	const messages = await readFile(join(build, "installer.zh-cn.isl"), "utf8");
	const keys = new Set(Array.from(script.matchAll(/CustomMessage\('([A-Za-z0-9]+)'\)/g), (m) => m[1]));
	assert.ok(keys.has("InstallNow") && keys.has("SpaceAvailable"));
	for (const key of keys) {
		assert.match(script, new RegExp(`^english\\.${key}=.+`, "m"));
		assert.ok(script.includes(`chinesesimplified.${key}=`) || messages.includes(`\n${key}=`), key);
	}
});

// 只检查 Inno 源码合同；真实行为留给 W1/W4 隔离客体。

test("protocol: pre-existing or unreadable user and machine registrations stop setup before writing", async () => {
	const script = await protocolScript();
	assert.doesNotMatch(script, /^\[Registry\]/im);
	assert.match(script, /function PrepareToInstall[\s\S]*not ProtocolAvailable[\s\S]*CustomMessage\('ProtocolConflict'\)/);
	for (const hive of ["HKCU", "HKLM"]) {
		for (const view of ["KEY_WOW64_32KEY", "KEY_WOW64_64KEY"]) {
			assert.ok(script.includes(`ProtocolAbsent(${hive}, ${view})`), `${hive} ${view}`);
		}
	}
	assert.match(script, /Result := Status = ERROR_FILE_NOT_FOUND;/);
	assert.match(script, /RegCreateKeyTransactedW[\s\S]*Disposition = REG_CREATED_NEW_KEY/);
});

test("protocol: uninstall checks the owner and exact handler, icon and URL values before deleting anything", async () => {
	const script = await protocolScript();
	assert.doesNotMatch(script, /uninsdelete(?:key|value)|RegDeleteKeyIncludingSubkeys|RegDeleteTree/i);
	assert.match(script, /CurUninstallStepChanged[\s\S]*usUninstall[\s\S]*Log\('pi-square protocol conflict/);
	assert.match(script, /ValueType = REG_SZ[\s\S]*Size = ExpectedSize[\s\S]*Actual = Expected/);
	for (const value of [
		"ProtocolValue(Key, '', 'URL:pi-square Protocol', Removing)",
		"ProtocolValue(Key, 'URL Protocol', '', Removing)",
		"ProtocolValue(Key, 'pi-square Owner', Owner, Removing)",
		"ProtocolValue(Key, '', Launcher + ',0', Removing)",
		`ProtocolValue(Key, '', '"' + Launcher + '" "%1"', Removing)`,
	]) assert.ok(script.includes(value), value);
	assert.match(script, /Launcher := ExpandConstant\('\{app\}\\pi-square\.exe'\)/);
	assert.match(script, /if not CheckProtocol\(Transaction, True\) then Exit;[\s\S]*RegDeleteKeyTransactedW/);
});

test("protocol: foreign values or children at any level prevent committing even a partial removal", async () => {
	const script = await protocolScript();
	assert.match(script, /RegQueryInfoKeyW[\s\S]*Children = ExpectedChildren[\s\S]*Values = ExpectedValues/);
	for (const [suffix, children, values] of [
		["", 2, 3],
		["\\DefaultIcon", 0, 1],
		["\\shell", 1, 0],
		["\\shell\\open", 1, 0],
		["\\shell\\open\\command", 0, 1],
	]) {
		assert.ok(script.includes(`ProtocolKey(Transaction, '${suffix}', ${children}, ${values}, Removing, Key)`), suffix);
	}
	const removal = script.slice(script.indexOf("function RemoveOwnedProtocol"), script.indexOf("procedure CurUninstall"));
	const deletes = removal.split(/\r?\n/).filter((line) => line.includes("RegDeleteKeyTransactedW"));
	assert.deepEqual(
		deletes.map((line) => line.trim()),
		["\\shell\\open\\command", "\\shell\\open", "\\shell", "\\DefaultIcon", ""].map(
			(suffix) =>
				`if RegDeleteKeyTransactedW(HKCU, ProtocolPath${suffix ? ` + '${suffix}'` : ""}, KEY_WOW64_64KEY, 0, Transaction, 0) <> 0 then Exit;`,
		),
	);
	assert.match(removal, /CommitTransaction\(Transaction\)[\s\S]*finally[\s\S]*CloseHandle\(Transaction\)/);
});

test("protocol: only a fresh installation stages the registration and installation failure closes it", async () => {
	const script = await protocolScript();
	assert.match(script, /ProtocolPath = 'Software\\Classes\\pi-square';/);
	assert.match(script, /Owner := '[^']*\{#AppVersion\}[^']*'[^;]*Info\.CreatedHigh[^;]*Info\.CreatedLow/);
	assert.match(script, /^Source: .*app\.asar";[^\r\n]*AfterInstall: StageProtocol$/m);
	assert.match(script, /procedure StageProtocol[\s\S]*not ProtocolAvailable[\s\S]*not CheckProtocol\(PendingProtocol, False\)/);
	assert.match(script, /ssPostInstall[\s\S]*not CommitTransaction\(PendingProtocol\) then begin[^]*?Exit;\s*end;\s*ProtocolCommitted := True;/);
	assert.match(script, /procedure DeinitializeSetup[\s\S]*CloseHandle\(PendingProtocol\)/);
});

test("protocol: Inno keeps its uninstall files in the dedicated installer-managed directory", async () => {
	const script = await protocolScript();
	const setup = script.slice(script.indexOf("[Setup]"), script.indexOf("[Languages]"));
	assert.deepEqual(setup.match(/^UninstallFilesDir=.*$/gim), ["UninstallFilesDir={app}\\uninstall-inno"]);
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
	const installerScript = await protocolScript();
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
