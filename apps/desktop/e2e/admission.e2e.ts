import { mkdtemp, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import type { AdmissionAsk } from "../src/main/conversations/admission-window.js";
import type { AdmissionStep } from "../src/shared/admission-dialog.js";
import zh from "../src/shared/i18n/locales/zh/main.json";

// 仅替换语言设置来源。用生产宿主驱动实际构建的 preload/Renderer，无须给应用增加测试授权通道。
async function buildWindow(outDir: string) {
	await build({
		configFile: false,
		logLevel: "error",
		plugins: [{
			name: "admission-fixture-language",
			resolveId(id) { return id === "../i18n/index.js" ? "\0fixture-language" : null; },
			load(id) { return id === "\0fixture-language" ? 'export const getAppLanguage = () => "zh";' : null; },
		}],
		build: {
			outDir,
			lib: { entry: "src/main/conversations/admission-window.ts", formats: ["cjs"], fileName: () => "window.cjs" },
			rolldownOptions: { platform: "node", external: ["electron", /^node:/] },
		},
	});
}

describe("首次授权窗口", () => {
	it("验证主帧和独立桥，确认只提交一次，取消或父页重载不交付答复", async () => {
		const out = await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), ".admission-"));
		const step: AdmissionStep = {
			kind: "project", title: zh.admission.title, detail: zh.admission.detail,
			target: { cwd: "/example/".repeat(18), model: "local/example", endpoint: "https://example.invalid/v1" },
			initial: "text", options: [{ id: "text", label: zh.admission.text }, { id: "files", label: zh.runtime.workspaceTools, next: true }],
			labels: { ...zh.admission, cancel: zh.runtime.cancelManagedProject },
		};
		try {
			await buildWindow(out);
			const result = await browser.electron.execute(async (electron, entry, step) => {
				const { withAdmissionWindow } = process.getBuiltinModule("module").createRequire(entry)(entry);
				const parent = electron.BrowserWindow.getAllWindows().find((window) => window.webContents.getURL().includes("index.html"));
				if (!parent) throw new Error("Missing parent");
				if (parent.webContents.isLoadingMainFrame()) {
					await new Promise<void>((resolve) => parent.webContents.once("did-stop-loading", () => resolve()));
				}
				const states = [];
				for (const action of ["confirm", "cancel", "reload"]) {
					let visible = false;
					const outcome = await withAdmissionWindow(parent, "fixture", async (ask: AdmissionAsk) => {
						const shown = new Promise<Electron.BrowserWindow>((resolve) => {
							electron.app.once("browser-window-created", (_event, child) => child.once("show", () => resolve(child)));
						});
						const pending = ask(step);
						const child = await Promise.race([shown, pending.then(() => { throw new Error("Unexpected approval"); })]);
						const state = await child.webContents.executeJavaScript(`new Promise(resolve => {
							function check() {
								const button = document.querySelector('footer button:last-child');
								if (!button) return;
								observer.disconnect();
								resolve({ title: document.title, mode: document.documentElement.dataset.mode,
									isolated: !window.piSquare && !window.require, fits: button.getBoundingClientRect().bottom <= innerHeight });
							}
							const observer = new MutationObserver(check);
							observer.observe(document.body, { childList: true, subtree: true }); check();
						})`);
						visible = child.isModal() && child.getParentWindow() === parent && state.title === step.title && state.fits &&
							state.isolated && state.mode === (electron.nativeTheme.shouldUseDarkColors ? "dark" : "light");
						if (action === "reload") parent.reload();
						else await child.webContents.executeJavaScript(action === "confirm"
							? "document.querySelector('footer button:last-child').click()"
							: "document.querySelector('footer button:first-child').click()");
						const answer = await pending;
						ask.finish();
						return answer.choice;
					});
					states.push({ action, visible, outcome: outcome ?? "cancelled" });
				}
				return states;
			}, join(out, "window.cjs"), step);
			expect(result).toEqual([
				{ action: "confirm", visible: true, outcome: "text" },
				{ action: "cancel", visible: true, outcome: "cancelled" },
				{ action: "reload", visible: true, outcome: "cancelled" },
			]);
		} finally {
			await rm(out, { recursive: true, force: true });
		}
	});
});
