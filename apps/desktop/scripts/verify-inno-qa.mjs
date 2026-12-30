import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdtemp, open, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { appBuilderPath } from "app-builder-bin";
import { NtExecutable, NtExecutableResource, Resource } from "resedit";
import { parse } from "yaml";
import { z } from "zod";
import { verifyWindowsExecutableBranding, verifyWindowsLayoutBranding } from "./windows-executable-branding.mjs";
import { OVERLAY_FORMAT_VERSION, OVERLAY_HEADER_SIZE, OVERLAY_MAGIC } from "./windows-installer-shell.mjs";
import { WINDOWS_SANDBOX_BINARY_NAMES } from "./windows-sandbox-packaging.mjs";

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const commit = z.string().regex(/^[0-9a-f]{40}$/);
const semver = z.string().regex(/^(?:0|[1-9]\d{0,4})(?:\.(?:0|[1-9]\d{0,4})){2}$/);
const toolVersion = z.string().regex(/^(?:v|go|go version go)?\d+\.\d+(?:\.\d+){0,2}(?: windows\/amd64)?$/);
const fileRecord = z.object({ name: z.string(), bytes: z.int().positive(), sha256: digest });
// 只序列化可公开的固定字段；不传播工具路径、探针输出、运行环境或下载 URL。
const record = z.object({
	version: semver,
	clientCommit: commit,
	tools: z.object({
		node: toolVersion,
		pnpm: toolVersion,
		go: toolVersion,
		electron: toolVersion,
		electronBuilder: toolVersion,
		iscc: toolVersion,
		isccSha256: digest,
	}),
	sandbox: z.object({
		schemaVersion: z.literal(2),
		product: z.literal("pi-square"),
		gate: z.literal("G0"),
		signed: z.literal(false),
		fullSandboxVerified: z.literal(false),
		commit,
		version: semver,
		sourceTree: commit,
		repository: z.literal("pi-square-lab/pi-square-sandbox"),
		target: z.literal("x86_64-pc-windows-msvc"),
		rustc: z.string().regex(/^rustc \d+\.\d+\.\d+(?: \([0-9a-f]+ \d{4}-\d{2}-\d{2}\))?$/),
		archiveSha256: digest,
		binaries: z.array(fileRecord).length(WINDOWS_SANDBOX_BINARY_NAMES.length),
		notices: z.array(fileRecord).length(2),
	}),
});

class InnoQaError extends Error {}

function check(valid, message) {
	if (!valid) throw new InnoQaError(`[verify-inno-qa] ${message}`);
}

async function directory(path) {
	check((await lstat(path)).isDirectory() && (await realpath(path)) === path, "invalid layout directory");
}

async function regular(path, max = Infinity) {
	const file = await lstat(path);
	check(file.isFile() && file.nlink === 1 && file.size > 0 && file.size <= max, "invalid or linked artifact");
	return file.size;
}

async function smallFile(path, max = 16 * 1024 * 1024) {
	await regular(path, max);
	return readFile(path);
}

async function readAt(file, offset, length) {
	const buffer = Buffer.alloc(length);
	const { bytesRead } = await file.read(buffer, 0, length, offset);
	check(bytesRead === length, "truncated PE or overlay");
	return buffer;
}

// 与 Go FindOverlay 一致，从最后一个原始节的末尾开始，而非搜索整个 EXE 的魔数。
async function peEnd(file, start, size, inner = false) {
	const dos = await readAt(file, start, 64);
	const offset = dos.readUInt32LE(60);
	check(dos.readUInt16LE(0) === 0x5a4d && offset >= 64 && offset + 26 <= size, "invalid DOS header");
	const pe = await readAt(file, start + offset, 26);
	const machine = pe.readUInt16LE(4);
	const magic = pe.readUInt16LE(24);
	// Inno 6 的引导程序可以是 PE32；构建目标 x64 约束的是外壳、启动器和应用。
	check(
		pe.readUInt32LE() === 0x4550 &&
			((machine === 0x8664 && magic === 0x20b) || (inner && machine === 0x14c && magic === 0x10b)),
		"invalid PE architecture",
	);
	const count = pe.readUInt16LE(6);
	const table = offset + 24 + pe.readUInt16LE(20);
	check(count > 0 && count <= 96 && table + 40 * count <= size, "invalid PE section table");
	const sections = await readAt(file, start + table, 40 * count);
	let end = 0;
	for (let i = 0; i < sections.length; i += 40) {
		const bytes = sections.readUInt32LE(i + 16);
		const position = sections.readUInt32LE(i + 20);
		if (bytes) check(position >= table + sections.length && position + bytes <= size, "invalid PE section bounds");
		end = Math.max(end, position + bytes);
	}
	check(end > 0 && end <= size, "invalid PE length");
	return end;
}

async function inspectShell(file, size, scratch, version, name) {
	const end = await peEnd(file, 0, size);
	check(end < size && end <= 64 * 1024 * 1024, "missing overlay or oversized shell");
	const window = await readAt(file, end, Math.min(4 * 1024 * 1024, size - end));
	const padding = window.findIndex((byte) => byte !== 0);
	const header = window.subarray(padding, padding + OVERLAY_HEADER_SIZE);
	check(
		header.length === OVERLAY_HEADER_SIZE &&
			header.subarray(0, 16).equals(Buffer.from(OVERLAY_MAGIC)) &&
			header.readUInt32LE(16) === OVERLAY_FORMAT_VERSION &&
			header.readUInt32LE(20) === 0,
		"invalid installer overlay",
	);
	const offset = end + padding + OVERLAY_HEADER_SIZE;
	const bytes = size - offset;
	// G0 不签名，载荷后不存在证书表或任何额外尾部。
	check(bytes > 0 && header.readBigUInt64LE(24) === BigInt(bytes), "invalid payload length");
	await peEnd(file, offset, bytes, true);

	// 品牌复核只读外壳，不让 resedit 把整个 Electron 载荷复制到内存。
	const stub = await readAt(file, 0, end);
	const copy = join(scratch, "shell.bin");
	await writeFile(copy, stub, { flag: "wx" });
	await verifyWindowsExecutableBranding(copy);
	const { entries } = NtExecutableResource.from(NtExecutable.from(stub));
	const info = Resource.VersionInfo.fromEntries(entries);
	const strings = info[0]?.getStringValues({ lang: 1033, codepage: 1200 });
	const [major, minor, patch] = version.split(".").map(Number);
	const fixed = info[0]?.fixedInfo;
	check(
		fixed?.fileVersionMS === major * 65536 + minor &&
			fixed.productVersionMS === fixed.fileVersionMS &&
			fixed.fileVersionLS === patch * 65536 &&
			fixed.productVersionLS === fixed.fileVersionLS,
		"wrong installer fixed version",
	);
	check(
		info.length === 1 &&
			strings?.ProductVersion === version &&
			strings.FileVersion === `${version}.0` &&
			strings.OriginalFilename === name &&
			strings.FileDescription === "pi-square Setup",
		"wrong installer version or identity",
	);
	return { offset, bytes, sha256: header.subarray(32).toString("hex") };
}

async function inspectInstaller(path, name, version, scratch) {
	const bytes = await regular(path);
	const file = await open(path, "r");
	try {
		const payload = await inspectShell(file, bytes, scratch, version, name);
		const sha256 = createHash("sha256");
		const sha512 = createHash("sha512");
		const inner = createHash("sha256");
		let position = 0;
		for await (const chunk of file.createReadStream({ start: 0, autoClose: false })) {
			sha256.update(chunk);
			sha512.update(chunk);
			inner.update(chunk.subarray(Math.max(0, payload.offset - position)));
			position += chunk.length;
		}
		check(position === bytes && inner.digest("hex") === payload.sha256, "installer payload SHA-256 mismatch");
		return { name, bytes, sha256: sha256.digest("hex"), sha512: sha512.digest("base64"), payload };
	} finally {
		await file.close();
	}
}

async function verifyMetadata(root, version, installer, scratch) {
	const latest = parse((await smallFile(join(root, "latest.yml"), 1024 * 1024)).toString("utf8"), {
		maxAliasCount: 0,
	});
	const { name, bytes, sha512 } = installer;
	check(
		latest?.version === version &&
			latest.path === name &&
			latest.sha512 === sha512 &&
			isDeepStrictEqual(latest.platforms, ["win32-x64"]) &&
			isDeepStrictEqual(latest.files, [{ url: name, size: bytes, sha512 }]),
		"latest.yml does not match installer",
	);
	// 用构建时同一版本的工具复算所有分块，不能仅凭 gzip 可解压或分块总长度相符放行。
	const expected = await smallFile(join(root, `${name}.blockmap`));
	const output = join(scratch, "check.blockmap");
	const result = JSON.parse(
		childProcess.execFileSync(
			appBuilderPath,
			["blockmap", `--input=${join(root, name)}`, `--output=${output}`, "--compression=gzip"],
			{ encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"], timeout: 180000 },
		),
	);
	check(
		result.size === bytes && result.sha512 === sha512 && expected.equals(await smallFile(output)),
		"installer blockmap mismatch",
	);
}

async function verifyLayout(root, version, sandbox, manifestPath) {
	await directory(root);
	const pointer = await smallFile(join(root, "current.json"), 1024);
	check(pointer.equals(Buffer.from(`${JSON.stringify({ product: "pi-square", version })}\n`)), "wrong current.json");
	const versions = join(root, "versions");
	await directory(versions);
	check(isDeepStrictEqual(await readdir(versions), [version]), "unexpected Windows versions");
	const base = join(versions, version);
	const manifest = JSON.parse(await smallFile(manifestPath));
	check(manifest.version === version && Array.isArray(manifest.files), "invalid files manifest");
	const expected = new Map(manifest.files.map(({ path, size }) => [path, size]));
	check(
		expected.size === manifest.files.length && expected.get("resources/app.asar") > 0,
		"duplicate paths or missing app.asar",
	);
	const required = new Map([...sandbox.binaries, ...sandbox.notices].map((entry) => [entry.name, entry]));
	const prefix = "resources/sandbox/windows/";
	async function walk(dir, relative) {
		await directory(dir);
		for (const name of await readdir(dir)) {
			const path = join(dir, name);
			const key = relative + name;
			const item = await lstat(path);
			check(
				!/^app-update\.ya?ml$/i.test(name) && !/^tengen.*\.exe$/i.test(name),
				"unexpected update config or legacy executable",
			);
			if (item.isDirectory()) {
				await walk(path, `${key}/`);
				continue;
			}
			check(
				item.isFile() && item.nlink === 1 && expected.get(key) === item.size,
				"version tree differs from files manifest",
			);
			expected.delete(key);
			if (key.startsWith(prefix)) {
				const entry = required.get(key.slice(prefix.length));
				check(entry && entry.bytes === item.size, "unexpected sandbox file");
				const hash = createHash("sha256");
				for await (const chunk of createReadStream(path)) hash.update(chunk);
				check(hash.digest("hex") === entry.sha256, "sandbox SHA-256 mismatch");
				required.delete(entry.name);
			}
		}
	}
	await walk(base, "");
	check(!expected.size && !required.size, "incomplete version tree or missing sandbox files");
	const allowed = new Set(["current.json", "pi-square.exe", "resources", "versions"]);
	for (const name of await readdir(root)) {
		check(allowed.has(name), "unexpected layout root entry");
		if (name === "resources") {
			await directory(join(root, name));
			check(!(await readdir(join(root, name))).length, "unexpected root resources");
		}
	}
	const executables = [join(root, "pi-square.exe"), join(base, "pi-square.exe")];
	for (const path of executables) {
		const bytes = await regular(path);
		const file = await open(path, "r");
		try {
			await peEnd(file, 0, bytes);
		} finally {
			await file.close();
		}
	}
	await verifyWindowsLayoutBranding(root, version);
	return [...executables, ...WINDOWS_SANDBOX_BINARY_NAMES.map((name) => join(base, prefix, name))];
}

export function verifyUnsigned(paths) {
	const systemRoot = process.env.SystemRoot;
	check(process.platform === "win32" && systemRoot && isAbsolute(systemRoot), "Windows Authenticode required");
	const shell = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
	const script = `
$ErrorActionPreference = 'Stop'
foreach ($path in (ConvertFrom-Json -InputObject $env:PI_SQUARE_VERIFY_PATHS)) {
    $signature = Get-AuthenticodeSignature -LiteralPath $path
    if ($signature.Status -ne 'NotSigned' -or $signature.SignerCertificate -or $signature.TimeStamperCertificate) { throw 'Expected unsigned G0 executable' }
    Write-Output 'NotSigned'
}`;
	const result = childProcess.execFileSync(shell, ["-NoProfile", "-NonInteractive", "-Command", script], {
		env: { SystemRoot: systemRoot, PI_SQUARE_VERIFY_PATHS: JSON.stringify(paths) },
		encoding: "utf8",
		windowsHide: true,
		stdio: ["ignore", "pipe", "pipe"],
		timeout: 90000,
	});
	check(
		isDeepStrictEqual(
			result.trim().split(/\r?\n/),
			paths.map(() => "NotSigned"),
		),
		"incomplete signature evidence",
	);
}

// 仅用于本轮独占、不可并发改写的本地输出。静态复核不执行安装器、应用或随包沙盒。
export async function verifyInnoQa({ releaseDir, version, sandbox, clientCommit, tools }) {
	const parsed = record.safeParse({ version, sandbox, clientCommit, tools });
	check(parsed.success, "invalid build record");
	const members = (entries) => entries.map(({ name }) => name).sort();
	sandbox = parsed.data.sandbox;
	check(
		isDeepStrictEqual(members(sandbox.binaries), [...WINDOWS_SANDBOX_BINARY_NAMES].sort()) &&
			isDeepStrictEqual(members(sandbox.notices), ["LICENSE", "NOTICE"]),
		"incorrect sandbox input names",
	);
	check(typeof releaseDir === "string" && releaseDir.trim(), "local release directory required");
	const root = resolve(releaseDir);
	check(!root.startsWith("\\\\"), "local release directory required");
	const name = `pi-square-${version}-win-x64.exe`;
	const path = join(root, name);
	let stage = "output directory";
	try {
		await directory(root);
		const scratch = await mkdtemp(join(tmpdir(), "pi-square-inno-verify-"));
		try {
			stage = "installer";
			const installer = await inspectInstaller(path, name, version, scratch);
			stage = "version layout";
			const executables = await verifyLayout(join(root, "win-unpacked"), version, sandbox, `${path}.files.json`);
			stage = "metadata";
			await verifyMetadata(root, version, installer, scratch);
			stage = "Authenticode";
			verifyUnsigned([path, ...executables]);
			return {
				schemaVersion: 1,
				product: "pi-square",
				gate: "G0",
				mode: "test",
				platform: "win32-x64",
				...parsed.data,
				installer: { ...installer, signature: "NotSigned" },
				verification: {
					overlay: "passed",
					branding: "passed",
					layout: "passed",
					sandbox: "passed",
					metadata: "passed",
					unsigned: "passed",
					installation: "not_run",
					fullSandbox: "not_run",
				},
			};
		} finally {
			await rm(scratch, { recursive: true, force: true });
		}
	} catch (error) {
		// FS、YAML 和系统命令的异常可能包含本机路径、原文或完整命令。
		if (error instanceof InnoQaError) throw error;
		const code = typeof error?.code === "string" && /^E[A-Z_]{2,24}$/.test(error.code) ? ` (${error.code})` : "";
		throw new InnoQaError(`[verify-inno-qa] ${stage} verification failed${code}`);
	}
}
