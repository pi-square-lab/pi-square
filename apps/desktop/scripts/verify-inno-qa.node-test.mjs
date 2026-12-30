import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, link, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { appBuilderPath } from "app-builder-bin";
import { NtExecutable } from "resedit";
import { stringify } from "yaml";
import { buildWindowsUpdateMetadata, writeInnoVerificationManifest } from "./build-inno-installer.mjs";
import { verifyInnoQa } from "./verify-inno-qa.mjs";
import { brandInstallerExecutable, packInstallerWithOverlay } from "./windows-installer-shell.mjs";
import { WINDOWS_SANDBOX_BINARY_NAMES } from "./windows-sandbox-packaging.mjs";
import { createWindowsVersionLayout } from "./windows-version-layout.mjs";

const version = "0.1.14";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

// 全部 PE 仅含静态资源，不编译、不运行候选。这只覆盖文件合同，不是 ISCC 或安装验收。
async function fixture(t, shellVersion = version) {
	const releaseDir = await mkdtemp(join(tmpdir(), "pi-square-qa-test-"));
	t.after(() => rm(releaseDir, { recursive: true, force: true }));
	const root = join(releaseDir, "win-unpacked");
	const resources = join(root, "resources");
	const base = join(root, "versions", version);
	const sandboxPath = join(base, "resources", "sandbox", "windows");
	const stub = join(releaseDir, "shell.bin");
	const name = `pi-square-${version}-win-x64.exe`;
	const installer = join(releaseDir, name);
	await mkdir(join(resources, "sandbox", "windows"), { recursive: true });
	await writeFile(stub, Buffer.from(NtExecutable.createEmpty(false, false).generate()));
	await brandInstallerExecutable({ executablePath: stub, version: shellVersion, arch: "x64" });
	const image = await readFile(stub);
	const members = [];
	for (const name of [...WINDOWS_SANDBOX_BINARY_NAMES, "LICENSE", "NOTICE"]) {
		const contents = name.endsWith(".exe") ? image : Buffer.from(name);
		await writeFile(join(resources, "sandbox", "windows", name), contents);
		members.push({ name, bytes: contents.length, sha256: sha256(contents), privatePath: releaseDir });
	}
	await writeFile(join(resources, "app.asar"), "application");
	await copyFile(stub, join(root, "pi-square-launcher.exe"));
	await copyFile(stub, join(root, "pi-square.exe"));
	await createWindowsVersionLayout(root, version, join(root, "pi-square-launcher.exe"));
	await writeInnoVerificationManifest(base, `${installer}.files.json`, version);
	const built = await packInstallerWithOverlay({ stubPath: stub, payloadPath: stub, outputPath: installer });
	const { sha512, size } = JSON.parse(
		childProcess.execFileSync(
			appBuilderPath,
			["blockmap", `--input=${installer}`, `--output=${installer}.blockmap`, "--compression=gzip"],
			{ encoding: "utf8" },
		),
	);
	const latest = buildWindowsUpdateMetadata({ version, arch: "x64", fileName: name, sha512, size });
	await writeFile(join(releaseDir, "latest.yml"), stringify(latest));
	const options = {
		releaseDir,
		version,
		clientCommit: "a".repeat(40),
		sandbox: {
			schemaVersion: 2,
			product: "pi-square",
			gate: "G0",
			signed: false,
			fullSandboxVerified: false,
			commit: "b".repeat(40),
			sourceTree: "c".repeat(40),
			version: "0.1.0",
			rustc: "rustc 1.99.1 (12345678e 2026-10-01)",
			repository: "pi-square-lab/pi-square-sandbox",
			target: "x86_64-pc-windows-msvc",
			archiveSha256: "d".repeat(64),
			binaries: members.slice(0, 3),
			notices: members.slice(3),
			archive: releaseDir,
		},
		tools: {
			node: "24.24.0",
			pnpm: "12.29.0",
			go: "1.25.3",
			electron: "45.7.0",
			electronBuilder: "26.18.1",
			iscc: "6.7.0",
			isccSha256: "e".repeat(64),
			secret: "not-for-report",
		},
	};
	return { options, installer, image, built, root, base, sandboxPath, latest };
}

test("静态复核完整 G0 候选，只记录核验过的固定字段，不标记安装或主动沙盒通过", async (t) => {
	const { options, installer, image, built } = await fixture(t);
	const before = await readFile(installer);
	if (process.platform !== "win32") {
		await assert.rejects(verifyInnoQa(options), /Windows Authenticode required/);
		return;
	}
	const report = await verifyInnoQa(options);
	assert.equal(report.gate, "G0");
	assert.equal(report.clientCommit, options.clientCommit);
	assert.equal(report.installer.signature, "NotSigned");
	assert.equal(report.installer.sha256, sha256(before));
	assert.equal(report.installer.bytes, built.totalSize);
	assert.deepEqual(report.installer.payload, {
		offset: image.length + 64,
		bytes: image.length,
		sha256: built.payloadSha256,
	});
	assert.equal(report.sandbox.notices[1].sha256, sha256("NOTICE"));
	assert.equal(report.verification.installation, "not_run");
	assert.equal(report.verification.fullSandbox, "not_run");
	assert.doesNotMatch(JSON.stringify(report), /not-for-report|privatePath|pi-square-qa-test/);
	assert.deepEqual(await readFile(installer), before);
	const execute = childProcess.execFileSync;
	t.mock.method(childProcess, "execFileSync", (command, ...rest) =>
		command === appBuilderPath ? execute(command, ...rest) : "Valid\n",
	);
	await assert.rejects(verifyInnoQa(options), /signature evidence/);
});

test("拒绝非 x64、非零填充、未知格式、长度不符、载荷篡改和未签名尾部附加字节", async (t) => {
	const { options, installer, image } = await fixture(t);
	const data = await readFile(installer);
	const header = image.length;
	const pe = data.readUInt32LE(60);
	for (const [index, error] of [
		[pe + 4, /PE architecture/],
		[header, /overlay/],
		[header + 16, /overlay/],
		[header + 20, /overlay/],
		[header + 24, /payload length/],
		[header + 64, /DOS header/],
		[data.length - 1, /payload SHA-256/],
	]) {
		const changed = Buffer.from(data);
		changed[index] ^= 1;
		await writeFile(installer, changed);
		await assert.rejects(verifyInnoQa(options), error);
	}
	await writeFile(installer, Buffer.concat([image, Buffer.from("foreign"), data.subarray(header)]));
	await assert.rejects(verifyInnoQa(options), /overlay/);
	await writeFile(installer, Buffer.concat([data, Buffer.alloc(1)]));
	await assert.rejects(verifyInnoQa(options), /payload length/);
});

test("即使更新清单与安装包摘要一致也拒绝错误版本资源", async (t) => {
	const { options } = await fixture(t, "0.1.13");
	await assert.rejects(verifyInnoQa(options), /wrong installer fixed version/);
});

test("拒绝指针扩展、更新配置、三件套或许可的等长替换、硬链接与清单缺件", async (t) => {
	const { root, base, installer, options, sandboxPath } = await fixture(t);
	const pointer = join(root, "current.json");
	const original = await readFile(pointer);
	await writeFile(pointer, JSON.stringify({ product: "pi-square", version, pending: true }));
	await assert.rejects(verifyInnoQa(options), /current.json/);
	await writeFile(pointer, original);
	const update = join(base, "resources", "app-update.yml");
	await writeFile(update, "provider: generic");
	await assert.rejects(verifyInnoQa(options), /update config/);
	await rm(update);
	for (const file of [WINDOWS_SANDBOX_BINARY_NAMES[2], "NOTICE"]) {
		const path = join(sandboxPath, file);
		const bytes = await readFile(path);
		await writeFile(path, Buffer.alloc(bytes.length));
		await assert.rejects(verifyInnoQa(options), /sandbox SHA-256/);
		await writeFile(path, bytes);
	}
	const alias = join(options.releaseDir, "linked");
	await link(join(base, "resources", "app.asar"), alias);
	await assert.rejects(verifyInnoQa(options), /version tree differs/);
	await rm(alias);
	await rm(join(sandboxPath, "NOTICE"));
	await writeInnoVerificationManifest(base, `${installer}.files.json`, version);
	await assert.rejects(verifyInnoQa(options), /missing sandbox/);
});

test("拒绝目标、大小、摘要、分块内容和文件清单不一致", async (t) => {
	const { installer, options, latest } = await fixture(t);
	for (const change of [
		{ path: "legacy.exe" },
		{ sha512: "invalid" },
		{ platforms: ["win32-arm64"] },
		{ files: [{ ...latest.files[0], size: 1 }] },
	]) {
		await writeFile(join(options.releaseDir, "latest.yml"), stringify({ ...latest, ...change }));
		await assert.rejects(verifyInnoQa(options), /latest.yml/);
	}
	await writeFile(join(options.releaseDir, "latest.yml"), stringify(latest));
	const blockmap = await readFile(`${installer}.blockmap`);
	blockmap[blockmap.length - 1] ^= 1;
	await writeFile(`${installer}.blockmap`, blockmap);
	await assert.rejects(verifyInnoQa(options), /blockmap mismatch/);
	const manifest = JSON.parse(await readFile(`${installer}.files.json`));
	manifest.files.push(manifest.files[0]);
	await writeFile(`${installer}.files.json`, JSON.stringify(manifest));
	await assert.rejects(verifyInnoQa(options), /duplicate paths/);
});

test("拒绝无提交、重复名称、路径版本及工具路径冒充版本", async (t) => {
	const { options } = await fixture(t);
	await assert.rejects(verifyInnoQa({ ...options, releaseDir: join(options.releaseDir, "private-path") }), {
		message: "[verify-inno-qa] output directory verification failed (ENOENT)",
	});
	await assert.rejects(verifyInnoQa({ ...options, version: "../0.1.14" }), /invalid build record/);
	await assert.rejects(
		verifyInnoQa({ ...options, sandbox: { ...options.sandbox, gate: "approved" } }),
		/invalid build record/,
	);
	await assert.rejects(
		verifyInnoQa({ ...options, sandbox: { ...options.sandbox, commit: null } }),
		/invalid build record/,
	);
	await assert.rejects(
		verifyInnoQa({ ...options, tools: { ...options.tools, iscc: options.releaseDir } }),
		/invalid build record/,
	);
	options.sandbox.binaries[0] = options.sandbox.binaries[1];
	await assert.rejects(verifyInnoQa(options), /sandbox input names/);
});
