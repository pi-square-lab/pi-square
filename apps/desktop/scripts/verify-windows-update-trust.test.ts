import childProcess from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { copyFile, cp, link, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { verifyWindowsUpdateTrust } from "./verify-windows-update-trust";

const fingerprint = "a".repeat(64);
const hash = (data: string) => createHash("sha256").update(data).digest("hex");

async function candidate() {
	const root = await mkdtemp(join(import.meta.dirname, "verify-windows-update-trust-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const dir = join(root, "candidate");
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	const policy = {
		publicKey: publicKey.export({ type: "spki", format: "pem" }),
		certificateSha256: fingerprint,
		currentVersion: "0.1.9",
		arch: "x64",
		channel: "internal",
	};
	const json = join(dir, "pi-square-update.json");
	const installer = join(dir, "pi-square-0.1.10-win-x64.exe");
	const launcher = join(dir, "pi-square.exe");
	const application = join(dir, "versions", "0.1.10", "pi-square.exe");
	const resources = join(dir, "versions", "0.1.10", "resources");
	await mkdir(resources, { recursive: true });
	await writeFile(join(dir, "current.json"), '{"product":"pi-square","version":"0.1.10"}\n');
	await writeFile(join(resources, "app.asar"), "archive");
	await writeFile(join(resources, "worker.mjs"), "worker");
	await writeFile(installer, "installer");
	await writeFile(launcher, "launcher");
	await writeFile(application, "application");
	const versionTree = hash([
		["pi-square.exe", hash("application")],
		["resources/app.asar", hash("archive")],
		["resources/worker.mjs", hash("worker")],
	].map((record) => JSON.stringify(record) + "\n").join(""));
	async function issue(extra: Record<string, unknown> = {}) {
		const data = Buffer.from(JSON.stringify({
			product: "pi-square", appId: "dev.pi-square.desktop", platform: "win32", arch: "x64",
			version: "0.1.10", channel: "internal", expires: "2099-01-01T00:00:00Z",
			installer: hash("installer"), launcher: hash("launcher"), application: hash("application"), versionTree, ...extra,
		}));
		await writeFile(json, data);
		await writeFile(`${json}.sig`, sign(null, data, privateKey));
	}
	await issue();
	return { root, dir, policy, json, installer, launcher, application, issue };
}

async function installedFixture() {
	const fixture = await candidate();
	const { root, dir } = fixture;
	const installed = join(root, "installed copy");
	await mkdir(installed);
	for (const file of ["current.json", "pi-square.exe"]) await copyFile(join(dir, file), join(installed, file));
	await cp(join(dir, "versions"), join(installed, "versions"), { recursive: true });
	return { ...fixture, installed };
}

function trustedSigners() {
	vi.stubGlobal("process", new Proxy(process, { get: (obj, key) => key === "platform" ? "win32" : Reflect.get(obj, key) }));
	vi.stubEnv("SystemRoot", tmpdir());
	return vi.spyOn(childProcess, "execFileSync").mockReturnValue(fingerprint);
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

it("先验证独立签名，再拒绝非本产品、错误渠道、过期和非前进版本", async () => {
	const { dir, policy, json, issue } = await candidate();
	const other = await candidate();
	await expect(verifyWindowsUpdateTrust(dir, other.policy)).rejects.toThrow("Invalid pi-square update signature");
	await writeFile(json, "{}\n");
	await expect(verifyWindowsUpdateTrust(dir, policy)).rejects.toThrow("Invalid pi-square update signature");
	for (const change of [{ product: "tengen" }, { appId: "other" }, { platform: "linux" }, { versionTree: undefined }]) {
		await issue(change);
		await expect(verifyWindowsUpdateTrust(dir, policy)).rejects.toMatchObject({ name: "ZodError" });
	}
	for (const change of [{ arch: "arm64" }, { channel: "stable" }, { expires: "2000-01-01T00:00:00Z" }]) {
		await issue(change);
		await expect(verifyWindowsUpdateTrust(dir, policy)).rejects.toThrow("Wrong or expired");
	}
	for (const value of ["0.1.9", "0.1.8"]) {
		await issue({ version: value });
		await expect(verifyWindowsUpdateTrust(dir, policy)).rejects.toThrow("Expected a newer");
	}
});

it("安装器、启动器与应用必须分别匹配签名清单和固定证书", async () => {
	const { dir, policy, installer, launcher, application } = await candidate();
	const inspect = trustedSigners();
	await expect(verifyWindowsUpdateTrust(dir, policy)).resolves.toEqual({ version: "0.1.10", channel: "internal", arch: "x64" });
	expect(inspect.mock.calls.map(([, , options]) => options?.env?.PI_SQUARE_VERIFY_FILE)).toEqual([installer, launcher, application]);
	inspect.mockReturnValueOnce("b".repeat(64));
	await expect(verifyWindowsUpdateTrust(dir, policy)).rejects.toThrow("Unexpected pi-square signer");
	for (const [path, original] of [[installer, "installer"], [launcher, "launcher"], [application, "application"]]) {
		await writeFile(path, "damaged");
		await expect(verifyWindowsUpdateTrust(dir, policy)).rejects.toThrow("Mismatched pi-square update digest");
		await writeFile(path, original);
	}
});

it.each(["current.json", "app.asar", "worker.mjs", "extra.dll"])("拒绝签发后变更的 %s", async (name) => {
	const { dir, policy } = await candidate();
	trustedSigners();
	await expect(verifyWindowsUpdateTrust(dir, policy)).resolves.toMatchObject({ version: "0.1.10" });
	const path = name === "current.json" ? join(dir, name) : join(dir, "versions", "0.1.10", "resources", name);
	await writeFile(path, name === "current.json" ? '{"product":"pi-square","version":"0.1.9"}\n' : "changed");
	await expect(verifyWindowsUpdateTrust(dir, policy)).rejects.toThrow(/layout/);
});

it("拒绝版本树硬链接和缺少应用归档的已签发候选", async () => {
	const { dir, policy, issue } = await candidate();
	trustedSigners();
	const resources = join(dir, "versions", "0.1.10", "resources");
	const archive = join(resources, "app.asar");
	await link(archive, join(dir, "other"));
	await expect(verifyWindowsUpdateTrust(dir, policy)).rejects.toThrow(/layout file/);
	await rm(archive);
	await issue({ versionTree: hash(`${JSON.stringify(["pi-square.exe", hash("application")])}\n${JSON.stringify(["resources/worker.mjs", hash("worker")])}\n`) });
	await expect(verifyWindowsUpdateTrust(dir, policy)).rejects.toThrow(/layout digest/);
});

it("独立安装根不需要清单或安装器，必须用原策略验证两份已安装程序的签名", async () => {
	const { dir, policy, installed } = await installedFixture();
	const inspect = trustedSigners();
	const verify = () => verifyWindowsUpdateTrust(dir, policy, installed);
	await expect(verify()).resolves.toEqual({ version: "0.1.10", channel: "internal", arch: "x64" });
	expect((await readdir(installed)).sort()).toEqual(["current.json", "pi-square.exe", "versions"]);
	for (const path of [join(installed, "pi-square.exe"), join(installed, "versions", "0.1.10", "pi-square.exe")]) {
		inspect.mockImplementation((_file, _args, options) =>
			options?.env?.PI_SQUARE_VERIFY_FILE === path ? "b".repeat(64) : fingerprint,
		);
		await expect(verify()).rejects.toThrow("Unexpected pi-square signer");
	}
});

it.each([
	["current.json", /layout pointer/],
	["pi-square.exe", /update digest/],
	["versions/0.1.10/pi-square.exe", /update digest/],
	["versions/0.1.10/resources/app.asar", /layout digest/],
	["versions/0.1.10/resources/worker.mjs", /layout digest/],
	["versions/0.1.10/extra.dll", /layout digest/],
] as const)("拒绝与同次已验清单不一致的安装文件 %s", async (name, error) => {
	const { dir, policy, installed } = await installedFixture();
	trustedSigners();
	await writeFile(join(installed, name), "changed");
	await expect(verifyWindowsUpdateTrust(dir, policy, installed)).rejects.toThrow(error);
});

it("拒绝相同、双向嵌套或经联接点别名提供的根以及安装树硬链接", async () => {
	const { root, dir, policy, installed } = await installedFixture();
	const alias = join(root, "alias");
	await symlink(installed, alias, "junction");
	trustedSigners();
	for (const path of [dir, root, join(dir, "versions")])
		await expect(verifyWindowsUpdateTrust(dir, policy, path)).rejects.toThrow(/separate/);
	await expect(verifyWindowsUpdateTrust(dir, policy, alias)).rejects.toThrow(/directory/);
	await link(join(installed, "versions", "0.1.10", "resources", "worker.mjs"), join(root, "worker"));
	await expect(verifyWindowsUpdateTrust(dir, policy, installed)).rejects.toThrow(/layout file/);
});

it.runIf(process.platform === "win32")("CLI 要求显式安装参数和两根之外的策略文件", async () => {
	const { root, dir, policy, installed } = await installedFixture();
	const script = join(import.meta.dirname, "verify-windows-update-trust.ts");
	function refuse(path: string, args: string[], reason: RegExp) {
		const result = childProcess.spawnSync(process.execPath, [script, dir, path, ...args], {
			env: { SystemRoot: process.env.SystemRoot }, encoding: "utf8", timeout: 10000, windowsHide: true,
		});
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(reason);
	}
	for (const folder of [dir, installed]) {
		const path = join(folder, "policy.json");
		await writeFile(path, JSON.stringify(policy));
		refuse(path, ["--installed", installed], /Policy must be outside/);
	}
	const alias = join(root, "alias");
	await symlink(installed, alias, "junction");
	refuse(join(alias, "policy.json"), ["--installed", installed], /non-linked/);
	const external = join(root, "policy.json");
	await writeFile(external, JSON.stringify(policy));
	refuse(external, ["--installed", dir], /separate/);
	for (const args of [[installed], ["--installed"], ["--unknown", installed], ["--installed", ""]])
		refuse(external, args, /Expected Windows/);
});

it.runIf(process.platform === "win32")("系统验签拒绝有有效清单但未签名的安装器", async () => {
	const { dir, policy } = await candidate();
	await expect(verifyWindowsUpdateTrust(dir, policy)).rejects.toThrow("Expected a valid timestamped Authenticode signature");
});
