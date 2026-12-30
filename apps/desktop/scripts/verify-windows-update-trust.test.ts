import childProcess from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { link, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { verifyWindowsUpdateTrust } from "./verify-windows-update-trust";

const fingerprint = "a".repeat(64);
const hash = (data: string) => createHash("sha256").update(data).digest("hex");

async function candidate() {
	const dir = await mkdtemp(join(await realpath(tmpdir()), "pi-square-trust-"));
	onTestFinished(() => rm(dir, { recursive: true, force: true }));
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
	return { dir, policy, json, installer, launcher, application, issue };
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
	vi.stubGlobal("process", new Proxy(process, { get: (obj, key) => key === "platform" ? "win32" : Reflect.get(obj, key) }));
	vi.stubEnv("SystemRoot", tmpdir());
	const inspect = vi.spyOn(childProcess, "execFileSync").mockReturnValue(fingerprint);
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
	vi.stubGlobal("process", new Proxy(process, { get: (obj, key) => key === "platform" ? "win32" : Reflect.get(obj, key) }));
	vi.stubEnv("SystemRoot", tmpdir());
	vi.spyOn(childProcess, "execFileSync").mockReturnValue(fingerprint);
	await expect(verifyWindowsUpdateTrust(dir, policy)).resolves.toMatchObject({ version: "0.1.10" });
	const path = name === "current.json" ? join(dir, name) : join(dir, "versions", "0.1.10", "resources", name);
	await writeFile(path, name === "current.json" ? '{"product":"pi-square","version":"0.1.9"}\n' : "changed");
	await expect(verifyWindowsUpdateTrust(dir, policy)).rejects.toThrow(/layout/);
});

it("拒绝版本树硬链接和缺少应用归档的已签发候选", async () => {
	const { dir, policy, issue } = await candidate();
	vi.stubGlobal("process", new Proxy(process, { get: (obj, key) => key === "platform" ? "win32" : Reflect.get(obj, key) }));
	vi.stubEnv("SystemRoot", tmpdir());
	vi.spyOn(childProcess, "execFileSync").mockReturnValue(fingerprint);
	const resources = join(dir, "versions", "0.1.10", "resources");
	const archive = join(resources, "app.asar");
	await link(archive, join(dir, "other"));
	await expect(verifyWindowsUpdateTrust(dir, policy)).rejects.toThrow(/layout file/);
	await rm(archive);
	await issue({ versionTree: hash(`${JSON.stringify(["pi-square.exe", hash("application")])}\n${JSON.stringify(["resources/worker.mjs", hash("worker")])}\n`) });
	await expect(verifyWindowsUpdateTrust(dir, policy)).rejects.toThrow(/layout digest/);
});

it.runIf(process.platform === "win32")("系统验签拒绝有有效清单但未签名的安装器", async () => {
	const { dir, policy } = await candidate();
	await expect(verifyWindowsUpdateTrust(dir, policy)).rejects.toThrow("Expected a valid timestamped Authenticode signature");
});
