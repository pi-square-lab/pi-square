/**
 * Desktop Electron batch-1 smoke: boot contract / config isolation / main-process mock probe.
 * Includes a first-send check on an isolated, unconfigured profile. Requires dist/ artifacts
 * or release/*-unpacked when PI_SQUARE_E2E_PACKAGED=1.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";

const EXPECTED_CONFIG_DIR = process.env.PI_SQUARE_CONFIG_DIR ?? ".pi-square-e2e";
const EXPECTED_PI_SQUARE_HOME = process.env.PI_SQUARE_HOME;

function normalizePath(p: string): string {
	return p.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
}

async function waitForRendererReady(): Promise<void> {
	await browser.waitUntil(
		async () => {
			const readyState = await browser.execute(() => document.readyState);
			return readyState === "complete" || readyState === "interactive";
		},
		{
			timeout: 60_000,
			timeoutMsg: "Renderer document did not become ready",
		},
	);
}

describe("pi-square Desktop smoke — boot contract", () => {
	it("main process is ready and has at least one live window", async () => {
		const snapshot = await browser.electron.execute((electron) => {
			const windows = electron.BrowserWindow.getAllWindows().filter((win) => !win.isDestroyed());
			return {
				ready: electron.app.isReady(),
				name: electron.app.getName(),
				desktopName: process.env.CHROME_DESKTOP,
				version: electron.app.getVersion(),
				windowCount: windows.length,
			};
		});

		expect(snapshot.ready).toBe(true);
		expect(snapshot.name.length).toBeGreaterThan(0);
		if (process.platform === "linux" && process.env.PI_SQUARE_E2E_PACKAGED === "1") {
			expect(snapshot.desktopName).toBe("pi-square.desktop");
		}
		expect(snapshot.version.length).toBeGreaterThan(0);
		expect(snapshot.windowCount).toBeGreaterThanOrEqual(1);
	});

	it("main window loads the main renderer (index.html)", async () => {
		const readMainUrl = async (): Promise<string> =>
			browser.electron.execute((electron) => {
				const windows = electron.BrowserWindow.getAllWindows().filter((win) => !win.isDestroyed());
				// Prefer a window that already loaded renderer/index.html when multiple exist.
				const preferred =
					windows.find((win) => {
						try {
							return win.webContents.getURL().includes("index.html");
						} catch {
							return false;
						}
					}) ?? windows[0];
				if (!preferred) return "";
				try {
					return preferred.webContents.getURL();
				} catch {
					return "";
				}
			});

		await browser.waitUntil(
			async () => {
				const mainUrl = await readMainUrl();
				if (mainUrl.includes("index.html")) return true;
				try {
					return (await browser.getUrl()).includes("index.html");
				} catch {
					return false;
				}
			},
			{
				timeout: 60_000,
				timeoutMsg: "Main window did not load renderer index.html",
			},
		);

		const mainUrl = await readMainUrl();
		const focusedUrl = await browser.getUrl();
		expect(mainUrl.includes("index.html") || focusedUrl.includes("index.html")).toBe(true);
	});

	it("renderer document is accessible", async () => {
		await waitForRendererReady();
		const body = await $("body");
		await expect(body).toExist();
	});
});

describe("pi-square Desktop smoke — config isolation", () => {
	it("E2E env vars are injected into the main process", async () => {
		const env = await browser.electron.execute(() => {
			return {
				piSquareE2e: process.env.PI_SQUARE_E2E,
				configDir: process.env.PI_SQUARE_CONFIG_DIR,
				piSquareHome: process.env.PI_SQUARE_HOME,
			};
		});

		expect(env.piSquareE2e).toBe("1");
		expect(env.configDir).toBe(EXPECTED_CONFIG_DIR);
		expect(env.piSquareHome).toBeTruthy();
		if (EXPECTED_PI_SQUARE_HOME) {
			expect(normalizePath(env.piSquareHome ?? "")).toBe(normalizePath(EXPECTED_PI_SQUARE_HOME));
		} else {
			// Without an explicit override, home must still use the isolated config dir name.
			expect(normalizePath(env.piSquareHome ?? "")).toContain(normalizePath(EXPECTED_CONFIG_DIR));
		}
	});

	it("Chromium userData uses the E2E isolation directory", async () => {
		const userData = await browser.electron.execute((electron) => electron.app.getPath("userData"));
		expect(normalizePath(userData)).toBe(`${normalizePath(EXPECTED_PI_SQUARE_HOME!)}/electron-user-data`);
	});
});

describe("普通会话跨进程准入", () => {
	it("空配置首次发送提示设置默认模型，并恢复输入", async () => {
		if (!EXPECTED_PI_SQUARE_HOME || existsSync(join(EXPECTED_PI_SQUARE_HOME, "agent", "models.json"))) {
			throw new Error("First-send smoke requires an isolated profile without configured models");
		}
		await waitForRendererReady();
		const editor = await $('[contenteditable="true"][role="textbox"]');
		await editor.waitForDisplayed({ timeout: 30000 });
		const skip = await $("//button[normalize-space()='跳过' or normalize-space()='Skip']");
		if (await skip.isDisplayed()) await skip.click();
		await editor.waitForClickable();
		await editor.click();
		if (await editor.getText()) {
			await browser.keys([process.platform === "darwin" ? "Meta" : "Control", "a"]);
			await browser.keys("Backspace");
		}
		await browser.keys("session-admission");
		await browser.keys("Enter");
		const action = await $("//button[normalize-space()='去设置模型' or normalize-space()='Set up models']");
		await action.waitForDisplayed({ timeout: 15000 });
		await expect($("body")).toHaveText(expect.stringMatching(/请先设置默认模型|Set a default model first/));
		await expect($('[contenteditable="true"][role="textbox"]')).toHaveText("session-admission");
	});
});

describe("pi-square Desktop smoke — main-process mock probe", () => {
	it("can mock dialog.showOpenDialogSync and intercept the call", async () => {
		const mockShowOpenDialog = await browser.electron.mock("dialog", "showOpenDialogSync");
		await mockShowOpenDialog.mockReturnValue(["pi-square-e2e-selection"]);

		await browser.electron.execute((electron) => {
			// Call tracking is the contract here. Do not also serialize the mocked array
			// through CDP while the mock service synchronizes its state over the same bridge.
			electron.dialog.showOpenDialogSync({
				properties: ["openFile"],
			});
		});

		expect(mockShowOpenDialog).toHaveBeenCalledTimes(1);
		expect(mockShowOpenDialog).toHaveBeenCalledWith({
			properties: ["openFile"],
		});
	});
});
