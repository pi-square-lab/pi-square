import { link, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getPiSquareHomePath, PI_SQUARE_HOME_ENV } from "@pi-square/action-rpc";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const temporaryRoots: string[] = [];
let previousHome: string | undefined;

/** desktop-config.json 的路径在模块加载时算好，所以每个用例重置模块并重设 PI_SQUARE_HOME。 */
async function loadStoreWithConfig(config: Record<string, unknown> | undefined): Promise<
	typeof import("./desktop-config-store.js") & {
		home: string;
		readDisk: () => Promise<Record<string, unknown>>;
		overwriteDisk: (config: Record<string, unknown>) => Promise<void>;
	}
> {
	const home = await mkdtemp(join(tmpdir(), "pi-square-config-"));
	temporaryRoots.push(home);
	process.env[PI_SQUARE_HOME_ENV] = home;
	getPiSquareHomePath();
	if (config) {
		await writeFile(join(home, "desktop-config.json"), JSON.stringify(config), "utf8");
	}
	vi.resetModules();
	const store = await import("./desktop-config-store.js");
	const readDisk = async () =>
		JSON.parse(await readFile(join(home, "desktop-config.json"), "utf8")) as Record<string, unknown>;
	const overwriteDisk = (next: Record<string, unknown>) =>
		writeFile(join(home, "desktop-config.json"), JSON.stringify(next), "utf8");
	return { ...store, home, readDisk, overwriteDisk };
}

beforeEach(() => {
	previousHome = process.env[PI_SQUARE_HOME_ENV];
});

afterEach(async () => {
	if (previousHome === undefined) delete process.env[PI_SQUARE_HOME_ENV];
	else process.env[PI_SQUARE_HOME_ENV] = previousHome;
	await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("defaultAgentMode 兼容旧字段名", () => {
	it("只有旧 agentMode 字段的配置仍能读出", async () => {
		const store = await loadStoreWithConfig({ agentMode: "coding" });
		expect((await store.readDesktopConfig()).defaultAgentMode).toBe("coding");
	}, 20_000);

	it("新字段优先于旧字段", async () => {
		const store = await loadStoreWithConfig({ agentMode: "coding", defaultAgentMode: "work" });
		expect((await store.readDesktopConfig()).defaultAgentMode).toBe("work");
	});

	it("两个字段都没有时回落出厂默认 coding", async () => {
		const store = await loadStoreWithConfig({});
		expect((await store.readDesktopConfig()).defaultAgentMode).toBe("coding");
	});

	it("配置文件不存在时回落出厂默认 coding", async () => {
		const store = await loadStoreWithConfig(undefined);
		expect((await store.readDesktopConfig()).defaultAgentMode).toBe("coding");
	});

	it("已落盘的 work 不被新出厂默认改写", async () => {
		const store = await loadStoreWithConfig({ defaultAgentMode: "work" });
		expect((await store.readDesktopConfig()).defaultAgentMode).toBe("work");
	});

	it("无效值回落出厂默认 coding", async () => {
		const store = await loadStoreWithConfig({ defaultAgentMode: "nope" });
		expect((await store.readDesktopConfig()).defaultAgentMode).toBe("coding");
	});
});

describe("链接打开方式", () => {
	it("读出用户选的系统浏览器，缺省或非法值回落内置浏览器", async () => {
		expect((await (await loadStoreWithConfig({ linkOpenTarget: "system" })).readDesktopConfig()).linkOpenTarget).toBe(
			"system",
		);
		expect((await (await loadStoreWithConfig({ linkOpenTarget: "chrome" })).readDesktopConfig()).linkOpenTarget).toBe(
			"builtin",
		);
		expect((await (await loadStoreWithConfig({})).readDesktopConfig()).linkOpenTarget).toBe("builtin");
	});
});

describe("默认终端", () => {
	it("持久化合法终端选项，缺省或非法值视为未配置（走本机默认优先级）", async () => {
		const store = await loadStoreWithConfig({});
		expect((await store.readDesktopConfig()).terminalShell).toBeUndefined();

		await store.updateDesktopConfig((current) => ({ ...current, terminalShell: "git-bash" }));
		expect((await store.readDisk()).terminalShell).toBe("git-bash");
		expect((await store.readDesktopConfig()).terminalShell).toBe("git-bash");

		expect(
			(await (await loadStoreWithConfig({ terminalShell: "unknown-shell" })).readDesktopConfig()).terminalShell,
		).toBeUndefined();
	});
});

describe("输入框引用 MCP", () => {
	it("缺省关闭；打开后写回磁盘仍在，非布尔值视为关闭", async () => {
		const store = await loadStoreWithConfig({});
		expect((await store.readDesktopConfig()).inputMcpReferences).toBe(false);

		await store.updateDesktopConfig((current) => ({ ...current, inputMcpReferences: true }));
		expect((await store.readDisk()).inputMcpReferences).toBe(true);
		expect((await store.readDesktopConfig()).inputMcpReferences).toBe(true);

		expect(
			(await (await loadStoreWithConfig({ inputMcpReferences: "yes" })).readDesktopConfig()).inputMcpReferences,
		).toBe(false);
	});
});

it("persists and clears each session assistance preference independently", async () => {
	const { mergeSessionAssistancePreferences } = await import("./session-assistance-preferences.js");
	const store = await loadStoreWithConfig({ schemaVersion: 2 });
	const title = { modelKey: "provider/title", reasoning: "off" };
	const promptPrediction = { modelKey: "provider/group/predict", reasoning: "high" };
	const save = (patch: unknown) =>
		store.updateDesktopConfig((config) => ({
			...config,
			sessionAssistance: mergeSessionAssistancePreferences(config.sessionAssistance, patch),
		}));

	expect((await store.readDesktopConfig()).sessionAssistance).toBeUndefined();
	await Promise.all([save({ title }), save({ promptPrediction })]);
	expect((await store.readDisk()).sessionAssistance).toEqual({ title, promptPrediction });
	expect((await store.readDesktopConfig()).sessionAssistance).toEqual({ title, promptPrediction });
	await save({ title: { modelKey: 42 }, promptPrediction: null });
	expect((await store.readDesktopConfig()).sessionAssistance).toEqual({ title });
	await save({ title: null });
	expect(await store.readDisk()).not.toHaveProperty("sessionAssistance");
});

describe("desktop config schema migration", () => {
	it("removes the legacy protocol property even on a write before the first read", async () => {
		const store = await loadStoreWithConfig({ schemaVersion: 2, modelHttp3: true, custom: 1 });
		await store.updateDesktopConfig((config) => ({ ...config, debugMode: true }));
		const disk = await store.readDisk();
		expect(disk).toMatchObject({ schemaVersion: 3, chromiumHttp3: true, custom: 1, debugMode: true });
		expect(disk).not.toHaveProperty("modelHttp3");
	});

	it("migrates an unversioned config to v3 and writes the new preferences back", async () => {
		const store = await loadStoreWithConfig({ projects: [], fieldFromNewerVersion: { keep: true } });
		const config = await store.readDesktopConfig();
		expect(config.schemaVersion).toBe(3);
		expect(config.notificationPreferences).toEqual({
			soundEnabled: true,
			systemScope: "away-from-session",
			soundScope: "always",
			soundVolume: 60,
			events: {
				completed: { systemEnabled: true, soundId: "soft-chime" },
				failed: { systemEnabled: true, soundId: "soft-chime" },
				actionRequired: { systemEnabled: true, soundId: "soft-chime" },
			},
		});
		expect(await store.readDisk()).toMatchObject({
			schemaVersion: 3,
			chromiumHttp3: false,
			fieldFromNewerVersion: { keep: true },
		});
	});

	it("normalizes invalid notification preferences", async () => {
		const store = await loadStoreWithConfig({
			schemaVersion: 2,
			notificationPreferences: {
				systemScope: "sometimes",
				soundScope: "always",
				soundVolume: 150,
				events: { completed: { systemEnabled: false, soundId: "from-disk" } },
			},
		});
		expect((await store.readDesktopConfig()).notificationPreferences).toEqual({
			soundEnabled: true,
			systemScope: "away-from-session",
			soundScope: "always",
			soundVolume: 100,
			events: {
				completed: { systemEnabled: false, soundId: "soft-chime" },
				failed: { systemEnabled: true, soundId: "soft-chime" },
				actionRequired: { systemEnabled: true, soundId: "soft-chime" },
			},
		});
	});

	it("preserves a future schema and unknown fields across read-modify-write", async () => {
		const store = await loadStoreWithConfig({
			schemaVersion: 7,
			future: { keep: true },
			notificationPreferences: {
				systemScope: "always",
				soundScope: "always",
				soundVolume: 50,
				futurePreference: "keep",
				events: {
					completed: { systemEnabled: true, soundId: null, futureEventPreference: "keep" },
					futureEvent: { future: true },
				},
			},
		});
		const config = await store.readDesktopConfig();
		expect(config.schemaVersion).toBe(7);
		await store.updateDesktopConfig((current) => ({ ...current, debugMode: true }));
		expect(await store.readDisk()).toMatchObject({
			schemaVersion: 7,
			future: { keep: true },
			debugMode: true,
			notificationPreferences: {
				futurePreference: "keep",
				events: {
					completed: { futureEventPreference: "keep" },
					futureEvent: { future: true },
				},
			},
		});
	});
});

describe("写回配置不丢本版本不认识的字段", () => {
	// 新旧版本共用同一份 ~/.pi-square：旧版读配置时按白名单解析，不认识的字段（如 0.5.58 之于
	// sshHosts）不进内存，随后任何一次写回都会把它从磁盘上抹掉。
	it("读改写之后，磁盘上未知字段原样保留", async () => {
		const future = { hosts: [{ id: "h1", target: "user@example" }] };
		const store = await loadStoreWithConfig({ projects: [], fieldFromNewerVersion: future });
		await store.updateDesktopConfig((current) => ({ ...current, debugMode: true }));
		const disk = await store.readDisk();
		expect(disk.fieldFromNewerVersion).toEqual(future);
		expect(disk.debugMode).toBe(true);
	});

	it("已知字段显式置空仍能删除", async () => {
		const store = await loadStoreWithConfig({ projects: [], remoteControl: { cloudEnabled: true, devices: [] } });
		await store.updateDesktopConfig((current) => ({ ...current, remoteControl: undefined }));
		expect((await store.readDisk()).remoteControl).toBeUndefined();
	});

	it("并发更新不同字段时在最新配置上依次执行", async () => {
		const store = await loadStoreWithConfig({ projects: [], debugMode: false, language: "zh-CN" });
		let releaseFirst!: () => void;
		const firstCanFinish = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		let firstStarted!: () => void;
		const firstDidStart = new Promise<void>((resolve) => {
			firstStarted = resolve;
		});

		const first = store.updateDesktopConfig(async (current) => {
			firstStarted();
			await firstCanFinish;
			return { ...current, debugMode: true };
		});
		await firstDidStart;
		const second = store.updateDesktopConfig((current) => ({ ...current, language: "en" }));
		releaseFirst();

		await Promise.all([first, second]);
		expect(await store.readDisk()).toMatchObject({ debugMode: true, language: "en" });
	});

	it("读取会等待排在它前面的配置更新并返回最新快照", async () => {
		const store = await loadStoreWithConfig({ projects: [], debugMode: false });
		let releaseUpdate!: () => void;
		const updateCanFinish = new Promise<void>((resolve) => {
			releaseUpdate = resolve;
		});
		let updateStarted!: () => void;
		const updateDidStart = new Promise<void>((resolve) => {
			updateStarted = resolve;
		});

		const update = store.updateDesktopConfig(async (current) => {
			updateStarted();
			await updateCanFinish;
			return { ...current, debugMode: true };
		});
		await updateDidStart;
		const read = store.readDesktopConfig();
		releaseUpdate();

		await expect(update).resolves.toMatchObject({ debugMode: true });
		await expect(read).resolves.toMatchObject({ debugMode: true });
	});

	it("一次更新失败不会阻断后续配置更新", async () => {
		const store = await loadStoreWithConfig({ projects: [], debugMode: false });

		const failed = store.updateDesktopConfig(() => {
			throw new Error("injected failure");
		});
		const recovered = store.updateDesktopConfig((current) => ({ ...current, debugMode: true }));

		await expect(failed).rejects.toThrow("injected failure");
		await expect(recovered).resolves.toMatchObject({ debugMode: true });
		expect(await store.readDisk()).toMatchObject({ debugMode: true });
	});
});

describe("SSH 主机只认 pi-square 本机登记", () => {
	const host = { id: "h1", label: "构建机", target: "build-01", source: "manual" as const };

	it("从磁盘恢复 WSL 类型，不把无效发行版或未知传输当成 SSH", async () => {
		const distro = {
			id: "local",
			label: "开发机",
			kind: "wsl" as const,
			target: "Ubuntu-24.04",
			source: "manual" as const,
		};
		const store = await loadStoreWithConfig({ projects: [] });
		await store.writeSshHosts([host, { ...distro, port: 22, identityFile: "/unused" }]);
		expect(store.readConfigSync().sshHosts).toEqual([host, distro]);
		await expect(store.writeSshHosts([host, { ...distro, target: "-bad" }])).rejects.toThrow();
		expect((await store.readDesktopConfig()).sshHosts).toEqual([host, distro]);
		await store.writeSshHosts([host]);
		expect((await store.readDesktopConfig()).sshHosts).toEqual([host]);
	});

	it("旧版整份覆盖 desktop-config 后，主机仍在", async () => {
		const store = await loadStoreWithConfig({ projects: [] });
		await store.writeSshHosts([host]);
		await store.overwriteDisk({ projects: [], language: "zh-CN" });
		expect((await store.readDesktopConfig()).sshHosts).toEqual([host]);
		expect(store.readConfigSync().sshHosts).toEqual([host]);
	});

	it("内嵌旧登记不读取、不迁出；只允许显式新建", async () => {
		const store = await loadStoreWithConfig({ projects: [], sshHosts: [host] });
		expect(store.readConfigSync().sshHosts ?? []).toEqual([]);
		expect((await store.readDesktopConfig()).sshHosts ?? []).toEqual([]);
		await store.updateDesktopConfig((current) => ({ ...current, debugMode: true }));
		expect((await store.readDisk()).sshHosts).toBeUndefined();
		expect(await readdir(store.home)).not.toContain("ssh-hosts.json");
		await store.writeSshHosts([host]);
		expect(store.readConfigSync().sshHosts).toEqual([host]);
	});

	it("不认领未标记的列表，不把同 ID 的新机器覆盖到旧文件", async () => {
		const store = await loadStoreWithConfig({ projects: [] });
		const old = join(store.home, "ssh-hosts.json");
		const original = JSON.stringify({ version: 1, hosts: [host] });
		await writeFile(old, original);
		expect(store.readConfigSync().sshHosts ?? []).toEqual([]);
		const fresh = { ...host, target: "fresh.invalid" };
		await store.writeSshHosts([fresh]);
		expect((await store.readDesktopConfig()).sshHosts).toEqual([fresh]);
		expect(await readFile(old, "utf8")).toBe(original);
	});

	it("拒绝重复 ID、非法目标与无效端口，不能隐式改连默认端口", async () => {
		const store = await loadStoreWithConfig({ projects: [] });
		await store.writeSshHosts([host]);
		await expect(store.writeSshHosts([host, { ...host, target: "other.invalid" }])).rejects.toThrow();
		await expect(store.writeSshHosts([{ ...host, port: 70000 }])).rejects.toThrow();
		await expect(store.writeSshHosts([{ ...host, target: "-invalid" }])).rejects.toThrow();
		await expect(store.writeSshHosts([{ ...host, identityFile: "/u/.tengen2/key" }])).rejects.toThrow();
		expect(store.readConfigSync().sshHosts).toEqual([host]);
	});

	async function record(home: string) {
		const directory = join(home, "desktop-app", "ssh");
		const file = (await readdir(directory)).find((name) => name.endsWith(".pi-square.credential.json"));
		if (!file) throw new Error("Missing SSH registration");
		return join(directory, file);
	}

	it("未创建通用桌面配置时也能独立登记，并从本产品目录冷重开", async () => {
		const store = await loadStoreWithConfig(undefined);
		await store.writeSshHosts([host]);
		vi.resetModules();
		const reopened = await import("./desktop-config-store.js");
		expect(reopened.readSshHosts()).toEqual([host]);
		expect(await readdir(store.home)).not.toContain("desktop-config.json");
	});

	it("另一个产品根复制来的同名登记不能授权，也不能在下次保存时覆盖", async () => {
		const first = await loadStoreWithConfig({});
		await first.writeSshHosts([host]);
		const second = await loadStoreWithConfig({ debugMode: true });
		await second.writeSshHosts([{ ...host, target: "other.invalid" }]);
		const forged = await readFile(await record(first.home), "utf8");
		const path = await record(second.home);
		await writeFile(path, forged);
		expect(second.readConfigSync()).toMatchObject({ debugMode: true, sshHosts: undefined });
		expect(() => second.readSshHosts()).toThrow();
		await expect(second.writeSshHosts([])).rejects.toThrow();
		expect(await readFile(path, "utf8")).toBe(forged);
	});

	it.each(["hardlink", "junction"])("拒绝登记别名 %s，访问旧根前即停止", async (kind) => {
		const store = await loadStoreWithConfig({ debugMode: true });
		const other = join(store.home, ".tengen");
		await mkdir(other);
		if (kind === "hardlink") {
			await store.writeSshHosts([host]);
			await link(await record(store.home), join(other, "link"));
		} else {
			await mkdir(join(store.home, "desktop-app"));
			await symlink(other, join(store.home, "desktop-app", "ssh"), "junction");
		}
		expect(() => store.readSshHosts()).toThrow();
		await expect(store.writeSshHosts([host])).rejects.toThrow();
		expect(await readdir(other)).toEqual(kind === "hardlink" ? ["link"] : []);
	});

	it.each([
		{ schemaVersion: 2 },
		{ product: "tengen" },
		{ directoryId: "other" },
		{ hosts: [host, { ...host, kind: "wsl" }] },
		{ hosts: [{ ...host, kind: "future" }] },
		{ hosts: [{ ...host, port: "22" }] },
		{ hosts: [{ ...host, authMethod: "other" }] },
	])("损坏的登记只阻断远端，不回落到其它主机：%j", async (fields) => {
		const store = await loadStoreWithConfig({ debugMode: true });
		await store.writeSshHosts([host]);
		const path = await record(store.home);
		const original = JSON.parse(await readFile(path, "utf8"));
		await writeFile(path, JSON.stringify({ ...original, ...fields }));
		expect(() => store.readSshHosts()).toThrow();
		expect((await store.readDesktopConfig()).debugMode).toBe(true);
		expect(store.readConfigSync().sshHosts).toBeUndefined();
		await expect(store.writeSshHosts([host])).rejects.toThrow();
	});

	it("其他设置更新不会盖掉刚改过的主机列表", async () => {
		const store = await loadStoreWithConfig({ projects: [] });
		await store.writeSshHosts([host]);
		const moved = { ...host, target: "build-02" };
		await store.writeSshHosts([moved]);
		const updated = await store.updateDesktopConfig((current) => ({ ...current, debugMode: true, sshHosts: [host] }));
		expect(updated.sshHosts).toEqual([moved]);
		expect((await store.readDesktopConfig()).sshHosts).toEqual([moved]);
	});
});

describe("remote device and pairing persistence", () => {
	it("reads legacy IDs and keeps a stable device separate from current and pending pairings", async () => {
		const store = await loadStoreWithConfig({
			projects: [],
			remoteControl: {
				cloudEnabled: false,
				devices: [
					{ id: "legacy", name: "Phone", mobileSecretHash: "h", mobileIdentityKey: "key", createdAt: 1 },
					{
						id: "stable",
						pairingId: "current-pairing",
						pairedAt: 9,
						name: "Custom",
						renamed: true,
						desktopControl: false,
						mobileSecretHash: "h2",
						mobileIdentityKey: "key2",
						createdAt: 2,
					},
				],
				pendingPairings: [
					{ pairingId: "pending", mobileSecretHash: "h3", expiresAt: 123 },
					{ pairingId: "invalid-identity", mobileSecretHash: "h", expiresAt: 123, mobileIdentityKey: 42 },
					{ pairingId: "invalid-expiry", mobileSecretHash: "h", expiresAt: "tomorrow" },
				],
			},
		});
		const remote = (await store.readDesktopConfig()).remoteControl!;
		expect(remote.devices[0]).toMatchObject({ id: "legacy", pairingId: "legacy", pairedAt: 1 });
		expect(remote.devices[1]).toMatchObject({
			id: "stable",
			pairingId: "current-pairing",
			pairedAt: 9,
			renamed: true,
			desktopControl: false,
			createdAt: 2,
		});
		expect(remote.pendingPairings).toEqual([{ pairingId: "pending", mobileSecretHash: "h3", expiresAt: 123 }]);
		await store.updateDesktopConfig((config) => ({ ...config, remoteControl: remote }));
		expect((await store.readDesktopConfig()).remoteControl).toEqual(remote);
	});
});
