import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";

const { app, shell, readDirectory } = vi.hoisted(() => ({
	app: { isPackaged: true, getPath: vi.fn(), on: vi.fn(), setAppUserModelId: vi.fn() },
	shell: { readShortcutLink: vi.fn(), writeShortcutLink: vi.fn() },
	readDirectory: vi.fn(),
}));
vi.mock("electron", () => ({ app, shell }));
vi.mock("node:fs/promises", async (original) => ({ ...(await original<object>()), readdir: readDirectory }));
vi.mock("./logger.js", () => ({ getAppLogger: () => ({ info: vi.fn(), warn: vi.fn() }) }));

import {
	initWindowsTaskbarIdentity,
	planShortcutRepair,
	resolveWindowsLauncher,
	WINDOWS_APP_USER_MODEL_ID,
} from "./windows-taskbar-identity";

const localAppData = "C:\\Users\\me\\AppData\\Local";
const defaultLauncher = `${localAppData}\\Programs\\pi-square\\pi-square.exe`;
const storeExecutable = `${localAppData}\\pi-square\\versions\\0.6.39\\pi-square.exe`;
const existing =
	(...paths: string[]) =>
	(path: string) =>
		paths.includes(path);

function innoFixture(parent = "自选 Apps") {
	const local = mkdtempSync(join(tmpdir(), "pi-square-taskbar-"));
	onTestFinished(() => {
		vi.unstubAllGlobals();
		vi.clearAllMocks();
		rmSync(local, { recursive: true, force: true });
	});
	const root = join(local, parent, "pi-square");
	mkdirSync(join(root, "uninstall-inno"), { recursive: true });
	const inner = join(root, "versions", "0.1.14", "pi-square.exe");
	const launcher = join(root, "pi-square.exe");
	const roaming = join(local, "Roaming");
	const pinned = win32.join(roaming, "Microsoft", "Internet Explorer", "Quick Launch", "User Pinned", "TaskBar");
	vi.stubGlobal(
		"process",
		Object.create(process, {
			platform: { value: "win32" },
			execPath: { value: inner },
			env: { value: { ...process.env, LOCALAPPDATA: local } },
		}),
	);
	app.getPath.mockImplementation((name: string) => (name === "appData" ? roaming : join(local, name)));
	const scanned = new Set<string>();
	const reads = new Set<string>();
	const links = new Map<string, { target: string; appUserModelId?: string }>();
	readDirectory.mockImplementation(async (directory: string) => {
		scanned.add(directory);
		return ["pi-square.lnk", "pi-square (2).lnk", "unrelated.lnk"];
	});
	shell.readShortcutLink.mockImplementation((path: string) => {
		reads.add(path);
		return links.get(path);
	});
	shell.writeShortcutLink.mockImplementation((path: string, mode: string, details: { target: string }) => {
		if (mode === "update" && !links.has(path)) return false;
		links.set(path, details);
		return true;
	});
	function start() {
		const events = new EventEmitter();
		const window = {};
		let appId: string | undefined;
		app.on.mockImplementation(events.on.bind(events));
		app.setAppUserModelId.mockImplementation((id: string) => {
			appId = id;
		});
		const identity = initWindowsTaskbarIdentity();
		events.emit("browser-window-created", {}, { setAppDetails: (details: object) => Object.assign(window, details) });
		return { appId, identity, window };
	}
	return { launcher, inner, local, pinned, scanned, reads, links, start };
}

it("Inno 自选目录初启和冷重开只修复本安装的任务栏固定项，不读写桌面或开始菜单", async () => {
	const { launcher, inner, pinned, local, scanned, reads, links, start } = innoFixture();
	writeFileSync(launcher, "launcher");
	const own = win32.join(pinned, "pi-square.lnk");
	const other = win32.join(pinned, "pi-square (2).lnk");
	const foreign = { target: win32.join(local, "pi-square", "versions", "0.1.14", "pi-square.exe") };
	links.set(own, { target: inner });
	links.set(other, foreign);
	const open = async () => {
		const { appId, window, identity } = start();
		expect(appId).toBe(WINDOWS_APP_USER_MODEL_ID);
		expect(window).toMatchObject({ appId, relaunchCommand: `"${launcher}"`, appIconPath: launcher });
		await identity?.repairShortcuts();
		expect(links.get(other)).toBe(foreign);
		expect(links.size).toBe(2);
		expect(scanned).toEqual(new Set([pinned]));
		expect(reads).toEqual(new Set([own, other]));
	};
	await open();
	const repaired = links.get(own);
	expect(repaired).toMatchObject({ target: launcher, appUserModelId: WINDOWS_APP_USER_MODEL_ID });
	await open();
	expect(links.get(own)).toBe(repaired);
});

it.each(["缺失", "被目录替换"])("Inno 启动器%s时仍设置任务栏身份，不回退默认目录或开始菜单", (state) => {
	// 即使根目录碰巧符合原更新仓的路径规则，也不能改用另一个安装的启动器。
	const { launcher, local, start, reads } = innoFixture("");
	const other = join(local, "Programs", "pi-square");
	mkdirSync(other, { recursive: true });
	writeFileSync(join(other, "pi-square.exe"), "other");
	if (state === "被目录替换") mkdirSync(launcher);
	const { identity, appId, window } = start();
	expect(identity).toBeUndefined();
	expect(appId).toBe(WINDOWS_APP_USER_MODEL_ID);
	expect(window).toEqual({});
	expect(reads.size).toBe(0);
});

describe("resolveWindowsLauncher", () => {
	it("首次安装后运行：用安装目录里的启动器", () => {
		const launcher = resolveWindowsLauncher(
			{ execPath: `${localAppData}\\Programs\\pi-square\\versions\\0.6.39\\pi-square.exe`, localAppData },
			existing(defaultLauncher),
		);
		expect(launcher?.path).toBe(defaultLauncher);
	});

	it("后台更新后运行：从开始菜单找回用户自选的安装目录", () => {
		const custom = "D:\\软件\\pi-square\\pi-square.exe";
		const launcher = resolveWindowsLauncher(
			{ execPath: storeExecutable, localAppData, startMenuTarget: custom },
			existing(custom),
		);
		expect(launcher?.path).toBe(custom);
	});

	it("后台更新后没有开始菜单项：回落到默认安装目录，也没有则放弃", () => {
		const paths = { execPath: storeExecutable, localAppData };
		expect(resolveWindowsLauncher(paths, existing(defaultLauncher))?.path).toBe(defaultLauncher);
		expect(resolveWindowsLauncher(paths, existing())).toBeUndefined();
	});

	it("开始菜单项指向版本目录时不把它当启动器", () => {
		const launcher = resolveWindowsLauncher(
			{ execPath: storeExecutable, localAppData, startMenuTarget: storeExecutable },
			existing(storeExecutable, defaultLauncher),
		);
		expect(launcher?.path).toBe(defaultLauncher);
	});
});

describe("planShortcutRepair", () => {
	const installed = resolveWindowsLauncher({ execPath: storeExecutable, localAppData }, existing(defaultLauncher));
	if (!installed) throw new Error("launcher expected");

	it("固定到旧版本目录的快捷方式改指启动器，修正后不再重复改写", () => {
		const repaired = planShortcutRepair(
			{ target: `${localAppData.toLowerCase()}\\pi-square\\versions\\0.6.30\\pi-square.exe` },
			installed,
		);
		expect(repaired).toMatchObject({
			target: defaultLauncher,
			icon: defaultLauncher,
			appUserModelId: WINDOWS_APP_USER_MODEL_ID,
		});
		expect(repaired && planShortcutRepair(repaired, installed)).toBeUndefined();
	});

	it("老安装器建的快捷方式补上应用标识", () => {
		expect(planShortcutRepair({ target: defaultLauncher }, installed)?.appUserModelId).toBe(
			WINDOWS_APP_USER_MODEL_ID,
		);
	});

	it("不碰其它程序的快捷方式", () => {
		expect(planShortcutRepair({ target: "C:\\Other\\versions\\1.0.0\\pi-square.exe" }, installed)).toBeUndefined();
		expect(planShortcutRepair({ target: "C:\\Windows\\explorer.exe" }, installed)).toBeUndefined();
		expect(planShortcutRepair({ target: "" }, installed)).toBeUndefined();
	});

	it("ZIP 解压运行的副本不接管安装版的快捷方式", () => {
		const portable = resolveWindowsLauncher(
			{ execPath: "E:\\pi-square\\versions\\0.6.39\\pi-square.exe", localAppData },
			existing("E:\\pi-square\\pi-square.exe", defaultLauncher),
		);
		if (!portable) throw new Error("launcher expected");
		expect(portable.path).toBe("E:\\pi-square\\pi-square.exe");
		expect(planShortcutRepair({ target: storeExecutable }, portable)).toBeUndefined();
	});
});

it("安装包、安装器与运行时使用同一个应用标识", () => {
	const root = join(import.meta.dirname, "..", "..");
	expect(readFileSync(join(root, "scripts", "prepare-pack.js"), "utf8")).toContain(
		`appId: "${WINDOWS_APP_USER_MODEL_ID}"`,
	);
	const installer = readFileSync(join(root, "build", "installer.iss"), "utf8");
	expect(installer).toContain(`#define AppUserModelId "${WINDOWS_APP_USER_MODEL_ID}"`);
	expect(installer.match(/AppUserModelID: "\{#AppUserModelId\}"/g)).toHaveLength(2);
});
