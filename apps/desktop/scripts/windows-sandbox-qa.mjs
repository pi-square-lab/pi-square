import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";
import AdmZip from "adm-zip";
import { verifyUnsigned } from "./verify-inno-qa.mjs";
import { stageWindowsSandboxBinaries, WINDOWS_SANDBOX_BINARY_NAMES as names } from "./windows-sandbox-packaging.mjs";

export const repository = "pi-square-lab/pi-square-sandbox";
const target = "x86_64-pc-windows-msvc";
const notices = ["LICENSE", "NOTICE"];
const capabilities = [
	"fullSandbox",
	"explicitRoots",
	"denyRead",
	"denyWrite",
	"tempRoot",
	"networkIsolation",
	"jobObjectKillTree",
	"clearEnv",
];
const sha = /^[a-f0-9]{64}$/;
const gitId = /^[a-f0-9]{40}$/;
export const archiveLimit = 32 * 1024 * 1024;
export const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

function requireMatch(condition, field) {
	if (!condition) throw new Error(`[sandbox-qa] rejected ${field}`);
}

// 仅读取合同中的 ASCII 文件，不将 ZIP 路径交给文件系统。adm-zip 同步解压按声明长度限制输出。
export function readBundle(bytes, expected) {
	requireMatch(bytes.length <= archiveLimit, "archive size");
	const zip = new AdmZip(bytes);
	requireMatch(zip.getEntryCount() === expected.length, "entry count");
	const entries = zip.getEntries();
	const files = new Map();
	let total = 0;
	for (const entry of entries) {
		const { entryName: name, header, attr } = entry;
		const type = (attr >>> 16) & 0o170000;
		const offset = header.offset;
		const raw = Buffer.from(name, "utf8");
		requireMatch(expected.includes(name) && !files.has(name) && raw.equals(entry.rawEntryName), "entry name");
		requireMatch(
			bytes.readUInt32LE(offset) === 0x04034b50 &&
				bytes.readUInt16LE(offset + 26) === raw.length &&
				raw.equals(bytes.subarray(offset + 30, offset + 30 + raw.length)),
			"local entry name",
		);
		requireMatch(
			!entry.isDirectory &&
				!(attr & 0x410) &&
				(!type || type === 0o100000) &&
				!header.encrypted &&
				[0, 8].includes(header.method),
			"entry type",
		);
		total += header.size;
		requireMatch(
			header.size > 0 && total <= archiveLimit && (header.method !== 0 || header.size === header.compressedSize),
			"expanded size",
		);
		const data = entry.getData();
		requireMatch(data.length === header.size, "entry length");
		files.set(name, data);
	}
	requireMatch(files.size === expected.length, "file set");
	return files;
}

function validateCapabilities(caps) {
	requireMatch(
		caps?.product === "pi-square" &&
			caps.version === 1 &&
			caps.probe === "passive" &&
			Array.isArray(caps.limitedReasons) &&
			!caps.limitedReasons.length &&
			capabilities.every((key) => caps[key] === true),
		"passive capabilities",
	);
}

function describe(name, data) {
	return { name, bytes: data.length, sha256: digest(data) };
}

export function validateLock(lock) {
	requireMatch(
		lock?.repository === repository &&
			lock.target === target &&
			gitId.test(lock.commit) &&
			gitId.test(lock.sourceTree) &&
			/^\d+\.\d+\.\d+$/.test(lock.version) &&
			sha.test(lock.archiveSha256) &&
			typeof lock.rustc === "string" &&
			/^rustc \d+\.\d+\.\d+ \([a-f0-9]+ [\d-]+\)$/.test(lock.rustc),
		"input lock",
	);
	requireMatch(
		Object.keys(lock.sandboxSha256).length === names.length &&
			names.every((name) => sha.test(lock.sandboxSha256[name])),
		"binary lock",
	);
}

export function verifyBundle(bytes, lock) {
	validateLock(lock);
	requireMatch(digest(bytes) === lock.archiveSha256, "archive SHA-256");
	const files = readBundle(bytes, [...names, ...notices, "README.md", "manifest.json"]);
	const manifest = JSON.parse(files.get("manifest.json").toString("utf8"));
	for (const key of ["repository", "target", "commit", "sourceTree", "version", "rustc"])
		requireMatch(manifest[key] === lock[key], key);
	requireMatch(
		manifest.schemaVersion === 2 &&
			manifest.product === "pi-square" &&
			manifest.gate === "G0" &&
			manifest.signed === false &&
			manifest.fullSandboxVerified === false,
		"G0 manifest",
	);
	const v = manifest.verification;
	requireMatch(
		v?.contracts === "passed" &&
			v.release === "passed" &&
			v.passive === "passed" &&
			v.fullSandbox === "not_run" &&
			typeof v.reason === "string" &&
			v.reason.trim(),
		"verification",
	);
	validateCapabilities(manifest.capabilities);
	requireMatch(Array.isArray(manifest.binaries) && manifest.binaries.length === names.length, "binary count");
	for (const name of names) {
		const data = files.get(name);
		const pe = data.readUInt32LE(0x3c);
		requireMatch(
			data.readUInt16LE() === 0x5a4d &&
				pe >= 64 &&
				pe + 26 <= data.length &&
				data.readUInt32LE(pe) === 0x4550 &&
				data.readUInt16LE(pe + 4) === 0x8664 &&
				data.readUInt16LE(pe + 24) === 0x20b,
			"x64 PE",
		);
		const actual = describe(name, data);
		requireMatch(
			actual.sha256 === lock.sandboxSha256[name] &&
				isDeepStrictEqual(
					actual,
					manifest.binaries.find((b) => b.name === name),
				),
			`binary ${name}`,
		);
	}
	return {
		files,
		sandbox: {
			...manifest,
			archiveSha256: lock.archiveSha256,
			notices: notices.map((name) => describe(name, files.get(name))),
		},
	};
}

function probe(sourceDir) {
	const env = { SystemRoot: process.env.SystemRoot, TEMP: tmpdir(), TMP: tmpdir() };
	const options = { cwd: sourceDir, env, encoding: "utf8", timeout: 30_000, windowsHide: true, maxBuffer: 64 * 1024 };
	verifyUnsigned(names.map((name) => join(sourceDir, name)));
	return JSON.parse(execFileSync(join(sourceDir, names[0]), ["--capabilities", "--json"], options));
}

export function prepareSandbox({ env = process.env, destinationDir, lock, inspect = probe } = {}) {
	requireMatch(
		env.PI_SQUARE_BUILD_ENV === "test" &&
			env.PI_SQUARE_VENDOR_PLATFORM === "win32-x64" &&
			!env.PI_SQUARE_WINDOWS_SANDBOX_HOST_PATH,
		"QA environment",
	);
	const path = env.PI_SQUARE_WINDOWS_SANDBOX_ARCHIVE;
	requireMatch(path && isAbsolute(path) && realpathSync.native(path) === resolve(path), "local archive path");
	const info = lstatSync(path);
	requireMatch(info.isFile() && info.nlink === 1 && info.size <= archiveLimit, "archive file");
	lock ??= JSON.parse(readFileSync(join(import.meta.dirname, "windows-sandbox-qa.lock.json"), "utf8"));
	requireMatch(env.PI_SQUARE_WINDOWS_SANDBOX_ARCHIVE_SHA256 === lock.archiveSha256, "expected SHA-256");
	const { files, sandbox } = verifyBundle(readFileSync(path), lock);
	const sourceDir = mkdtempSync(join(tmpdir(), "pi-square-sandbox-"));
	try {
		for (const name of names) writeFileSync(join(sourceDir, name), files.get(name), { flag: "wx" });
		const observed = inspect(sourceDir);
		validateCapabilities(observed);
		requireMatch(isDeepStrictEqual(observed, sandbox.capabilities), "probe result");
		if (destinationDir) {
			stageWindowsSandboxBinaries({ sourceDir, destinationDir });
			try {
				for (const name of notices) writeFileSync(join(destinationDir, name), files.get(name), { flag: "wx" });
				for (const { name, sha256 } of [...sandbox.binaries, ...sandbox.notices])
					requireMatch(digest(readFileSync(join(destinationDir, name))) === sha256, "staged digest");
			} catch (error) {
				rmSync(destinationDir, { recursive: true, force: true });
				throw error;
			}
		}
		return sandbox;
	} finally {
		rmSync(sourceDir, { recursive: true, force: true });
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const sandbox = prepareSandbox();
	console.log(`[sandbox-qa] G0 ${sandbox.commit} SHA256=${sandbox.archiveSha256} passive only`);
}
