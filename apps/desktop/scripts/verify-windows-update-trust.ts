import childProcess from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import sandboxBinaries from "./windows-sandbox-binaries.json" with { type: "json" };

// 只读核验候选和可选的安装副本，不下载、安装、发布或给 QA 应用配置更新源。
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const version = z.string().regex(/^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/);
const target = z.strictObject({
	product: z.literal("pi-square"),
	appId: z.literal("dev.pi-square.desktop"),
	platform: z.literal("win32"),
	arch: z.enum(["x64", "arm64"]),
	channel: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
	version,
	expires: z.iso.datetime(),
	installer: digest,
	launcher: digest,
	application: digest,
	versionTree: digest,
});
const policy = z.strictObject({
	publicKey: z.string().startsWith("-----BEGIN PUBLIC KEY-----"),
	certificateSha256: digest,
	sandboxSha256: z.record(z.enum(sandboxBinaries), digest),
	currentVersion: version,
	arch: target.shape.arch,
	channel: target.shape.channel,
});

function localPath(input: string) {
	const path = resolve(input);
	if (!input.trim() || path.startsWith("\\\\")) throw new Error("Expected a local verification path");
	return path;
}

function inside(root: string, path: string) {
	const location = relative(root, path);
	return !isAbsolute(location) && location !== ".." && !location.startsWith(`..${sep}`);
}

async function checkDirectory(path: string) {
	if (!(await lstat(path)).isDirectory() || (await realpath(path)) !== path)
		throw new Error("Invalid pi-square layout directory");
}

async function regular(path: string, limit = Infinity) {
	const file = await lstat(path);
	if (!file.isFile() || file.nlink !== 1 || file.size === 0 || file.size > limit || (await realpath(path)) !== path)
		throw new Error("Expected a local, non-linked verification file");
}

async function hash(path: string) {
	const sum = createHash("sha256");
	for await (const chunk of createReadStream(path)) sum.update(chunk);
	return sum.digest("hex");
}

// 摘要覆盖整个版本目录，包括解包的原生模块、动态导入和空文件；不采用本机区域排序。
async function verifyLayout(root: string, manifest: z.infer<typeof target>, trusted: z.infer<typeof policy>) {
	const certificate = trusted.certificateSha256;
	const pointer = join(root, "current.json");
	await regular(pointer, 16384);
	const expected = `${JSON.stringify({ product: manifest.product, version: manifest.version })}\n`;
	if (!(await readFile(pointer)).equals(Buffer.from(expected))) throw new Error("Unexpected pi-square layout pointer");
	await verifyExecutable(join(root, "pi-square.exe"), manifest.launcher, certificate);
	await checkDirectory(join(root, "versions"));
	const base = join(root, "versions", manifest.version);
	await checkDirectory(base);
	await verifyExecutable(join(base, "pi-square.exe"), manifest.application, certificate);
	const tree = createHash("sha256");
	let archive = false;
	// 签名树也可能原本就缺件；另按独立策略核对实际随包路径，不执行候选中的文件。
	const sandbox = new Map(sandboxBinaries.map((name) => [`resources/sandbox/windows/${name}`, trusted.sandboxSha256[name]]));
	async function walk(directory: string, prefix: string) {
		for (const name of (await readdir(directory)).sort()) {
			const file = join(directory, name);
			const entry = await lstat(file);
			const key = prefix + name;
			if (entry.isDirectory()) {
				await checkDirectory(file);
				await walk(file, `${key}/`);
				continue;
			}
			if (!entry.isFile() || entry.nlink !== 1 || (await realpath(file)) !== file)
				throw new Error("Invalid pi-square layout file");
			if (key === "resources/app.asar") archive = entry.size > 0;
			const sha256 = await hash(file);
			if (sandbox.has(key)) {
				if (!entry.size || sandbox.get(key) !== sha256) throw new Error("Unexpected Windows sandbox binary");
				sandbox.delete(key);
			}
			tree.update(`${JSON.stringify([key, sha256])}\n`);
		}
	}
	await walk(base, "");
	if (sandbox.size) throw new Error("Missing Windows sandbox binary");
	if (!archive || tree.digest("hex") !== manifest.versionTree) throw new Error("Mismatched pi-square layout digest");
}

// 路径只通过环境传给系统命令，不能作为 PowerShell 代码或通配符解析。
const inspect = `
$ErrorActionPreference = 'Stop'
$s = Get-AuthenticodeSignature -LiteralPath $env:PI_SQUARE_VERIFY_FILE
if ($s.Status -ne 'Valid' -or $s.SignatureType -ne 'Authenticode' -or !$s.TimeStamperCertificate -or !$s.SignerCertificate) {
  Write-Output 'untrusted'
  exit 0
}
$hash = [System.Security.Cryptography.SHA256]::Create()
try { [BitConverter]::ToString($hash.ComputeHash($s.SignerCertificate.RawData)).Replace('-', '').ToLowerInvariant() }
finally { $hash.Dispose() }
`;

async function verifyExecutable(path: string, sha256: string, certificate: string) {
	await regular(path);
	if ((await hash(path)) !== sha256) throw new Error("Mismatched pi-square update digest");
	const systemRoot = process.env.SystemRoot;
	if (process.platform !== "win32" || !systemRoot || !isAbsolute(systemRoot)) throw new Error("Windows is required");
	const shell = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
	const signer = childProcess.execFileSync(shell, ["-NoProfile", "-NonInteractive", "-Command", inspect], {
		env: { SystemRoot: systemRoot, PI_SQUARE_VERIFY_FILE: path },
		windowsHide: true,
		timeout: 30000,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	if (signer.trim() === "untrusted") throw new Error("Expected a valid timestamped Authenticode signature");
	if (signer.trim() !== certificate || (await hash(path)) !== sha256)
		throw new Error("Unexpected pi-square signer or changed artifact");
}

export async function verifyWindowsUpdateTrust(directory: string, trusted: unknown, installedDirectory?: string) {
	const expected = policy.parse(trusted);
	const root = localPath(directory);
	const installed = installedDirectory === undefined ? undefined : localPath(installedDirectory);
	if (installed && (inside(root, installed) || inside(installed, root)))
		throw new Error("Candidate and installed directories must be separate");
	await checkDirectory(root);
	if (installed) await checkDirectory(installed);
	const json = join(root, "pi-square-update.json");
	const signature = `${json}.sig`;
	await regular(json, 16384);
	await regular(signature, 64);
	const data = await readFile(json);
	const key = createPublicKey(expected.publicKey);
	if (key.asymmetricKeyType !== "ed25519" || !verify(null, data, key, await readFile(signature)))
		throw new Error("Invalid pi-square update signature");
	const manifest = target.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data)));
	if (manifest.channel !== expected.channel || manifest.arch !== expected.arch || Date.parse(manifest.expires) <= Date.now())
		throw new Error("Wrong or expired pi-square update target");
	const current = expected.currentVersion.split(".").map(Number);
	const next = manifest.version.split(".").map(Number);
	const changed = next.findIndex((part, index) => part !== current[index]);
	if (changed < 0 || next[changed] < current[changed]) throw new Error("Expected a newer pi-square version");
	const installer = join(root, `pi-square-${manifest.version}-win-${manifest.arch}.exe`);
	await verifyExecutable(installer, manifest.installer, expected.certificateSha256);
	await verifyLayout(root, manifest, expected);
	// 安装副本不提供自己的清单或信任根，必须匹配本次已通过验签的同一份候选。
	if (installed) await verifyLayout(installed, manifest, expected);
	if (Date.parse(manifest.expires) <= Date.now()) throw new Error("Expired pi-square update target");
	return { version: manifest.version, arch: manifest.arch, channel: manifest.channel };
}

if (import.meta.main) {
	const [, , directory, policyFile, option, installed] = process.argv;
	const withInstalled = process.argv.length === 6 && option === "--installed" && installed.trim().length > 0;
	if (process.platform !== "win32" || (process.argv.length !== 4 && !withInstalled))
		throw new Error("Expected Windows, candidate directory, trusted policy and optional --installed <directory>");
	const path = localPath(policyFile);
	if (inside(localPath(directory), path) || (installed && inside(localPath(installed), path)))
		throw new Error("Policy must be outside the candidate and installed directories");
	await regular(path, 16384);
	console.log(await verifyWindowsUpdateTrust(directory, JSON.parse(await readFile(path, "utf8")), installed));
}
