import { EventEmitter, once } from "node:events";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { BrowserWindow, BrowserWindowConstructorOptions } from "electron";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AdmissionPage, AdmissionStep } from "../../shared/admission-dialog.js";
import { cancelAdmissionWindows, withAdmissionWindow } from "./admission-window.js";

const dev = "http://127.0.0.1:3089";
const root = join(process.cwd(), "test-app.asar");
const app = Object.assign(new EventEmitter(), { isPackaged: false, getAppPath: () => root });
const step: AdmissionStep = {
	kind: "project",
	title: "Approve?",
	detail: "Text only",
	options: [{ id: "text", label: "Text" }],
	initial: "text",
	labels: {
		cancel: "Cancel",
		confirm: "Confirm",
		next: "Next",
		back: "Back",
		project: "Project",
		model: "Model",
		service: "Service",
		scope: "Scope",
		duration: "Duration",
		waiting: "Waiting",
	},
};

class Contents extends EventEmitter {
	mainFrame = { url: `${dev}/#/chat`, detached: false };
	ipc = new EventEmitter();
	isDestroyed = () => false;
	isLoadingMainFrame = () => false;
	getZoomFactor = () => 1.5;
	open?: () => { action: string };
	setWindowOpenHandler(open: () => { action: string }) {
		this.open = open;
	}
	pages: unknown[] = [];
	send(channel: string, payload: unknown) {
		if (channel === "pi-square:admission:page") this.pages.push(payload);
		this.emit(channel, payload);
	}
}

class Window extends EventEmitter {
	webContents = new Contents();
	destroyed = false;
	getBounds = () => ({ x: 0, y: 0, width: 1280, height: 800 });
	isDestroyed = () => this.destroyed;
	destroy() {
		this.destroyed = true;
		this.emit("closed");
	}
}

const children: Child[] = [];
class Child extends Window {
	constructor(readonly options: BrowserWindowConstructorOptions) {
		super();
		children.push(this);
		app.emit("created", this);
	}
	visible = false;
	show() {
		this.visible = true;
	}
	async loadURL(url: string) {
		this.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false, url });
		this.webContents.mainFrame.url = url;
		await once(this, "loaded");
	}
	post(channel: string, raw?: unknown, source: object = {}) {
		this.webContents.ipc.emit(
			`pi-square:admission:${channel}`,
			{
				sender: this.webContents,
				senderFrame: this.webContents.mainFrame,
				...source,
			},
			raw,
		);
	}
	async page(): Promise<AdmissionPage> {
		const [page] = await once(this.webContents, "pi-square:admission:page");
		return page;
	}
	ready() {
		const page = this.page();
		this.emit("loaded");
		this.post("ready");
		return page;
	}
}

vi.mock("electron", () => ({
	get app() {
		return app;
	},
	get BrowserWindow() {
		return Child;
	},
	nativeTheme: { shouldUseDarkColors: true },
	screen: { getDisplayMatching: () => ({ workArea: { width: 1024, height: 768 } }) },
}));
vi.mock("../i18n/index.js", () => ({ getAppLanguage: () => "en" }));

function reply({ requestId, stepId }: AdmissionPage) {
	return { requestId, stepId, choice: "text", checked: false, advanced: false };
}

function parent() {
	return new Window() as unknown as BrowserWindow;
}

async function created(): Promise<Child> {
	const [child] = await once(app, "created");
	return child;
}

beforeEach(() => {
	vi.stubEnv("PI_SQUARE_DESKTOP_DEV_URL", dev);
	app.isPackaged = false;
	children.length = 0;
});

afterEach(() => {
	cancelAdmissionWindows();
	vi.unstubAllEnvs();
	vi.useRealTimers();
});

it("只向已加载且握手成功的独立模态页发送步骤，忽略其他主帧、隐藏选择和重复回执", async () => {
	const owner = parent();
	const visibility: unknown[] = [];
	(owner.webContents as unknown as Contents).on("pi-square:session:admission-visibility", (payload: unknown) =>
		visibility.push(payload),
	);
	const result = withAdmissionWindow(owner, "project", async (ask) => {
		await ask(step);
		return ask({ ...step, kind: "warning", title: "Confirm" });
	});
	const child = await created();
	expect(child.options).toMatchObject({
		parent: owner,
		modal: true,
		show: false,
		width: 780,
		height: 768,
		webPreferences: {
			sandbox: true,
			nodeIntegration: false,
			contextIsolation: true,
			webviewTag: false,
			preload: join(process.cwd(), "dist/preload/admission.js"),
		},
	});
	expect(child.webContents.mainFrame.url).toBe(`${dev}/admission.html`);
	expect(child.webContents.open?.()).toEqual({ action: "deny" });
	const firstPage = child.page();
	child.post("ready");
	expect(child.visible).toBe(false);
	expect(visibility).toEqual([]);
	child.emit("loaded");
	const first = await firstPage;
	expect(child.visible).toBe(true);
	expect(first).toMatchObject({ dark: true, language: "en", title: "Approve?" });
	const secondPage = child.page();
	child.post("cancel", undefined, { senderFrame: null });
	child.post("respond", reply(first), { sender: owner.webContents });
	child.post("respond", reply(first), { senderFrame: { ...child.webContents.mainFrame } });
	child.post("respond", { ...reply(first), checked: true });
	child.post("respond", { ...reply(first), choice: "other" });
	await Promise.resolve();
	expect(child.webContents.pages).toEqual([first]);
	child.post("respond", reply(first));
	const second = await secondPage;
	expect(second.requestId).toBe(first.requestId);
	expect(second.stepId).not.toBe(first.stepId);
	child.post("respond", reply(first));
	child.post("respond", reply(second));
	await expect(result).resolves.toEqual(reply(second));
	expect(child.destroyed).toBe(true);
	expect(child.webContents.ipc.eventNames()).toEqual([]);
	expect(visibility).toEqual([
		{ cwd: "project", visible: true },
		{ cwd: "project", visible: false },
	]);
	expect(owner.webContents.listenerCount("did-start-navigation")).toBe(0);
	expect(app.listenerCount("before-quit")).toBe(0);
});

it("仅文本普通对话使用紧凑窗口，仍需主动确认", async () => {
	const owner = parent();
	const result = withAdmissionWindow(owner, "chat", async (ask) => {
		const answer = await ask({ ...step, kind: "conversation" });
		ask.finish();
		return answer.choice;
	});
	const child = await created();
	const page = await child.ready();
	expect(child.options.height).toBe(570);
	expect(child.visible).toBe(true);
	child.post("respond", reply(page));
	expect(await result).toBe("text");
	expect(child.destroyed).toBe(true);
});

it("前置校验失败不创建空白弹窗，也不向主窗口发送等待通知", async () => {
	const owner = parent();
	const visibility: unknown[] = [];
	(owner.webContents as unknown as Contents).on("pi-square:session:admission-visibility", (payload: unknown) =>
		visibility.push(payload),
	);
	const result = withAdmissionWindow(owner, "project", async () => {
		throw new Error("missing-model");
	});
	await Promise.resolve();
	if (children[0]) {
		children[0].emit("loaded");
		children[0].post("ready");
	}
	await expect(result).rejects.toThrow("missing-model");
	expect(visibility).toEqual([]);
	expect(children).toHaveLength(0);
});

it("最终确认前取消，迟到的 finish 必须中断资源准备", async () => {
	const owner = parent();
	const checking = once(app, "checking");
	const finished = once(app, "late-finish");
	const result = withAdmissionWindow(owner, "project", async (ask) => {
		await ask(step);
		app.emit("checking");
		await once(app, "continue");
		try {
			ask.finish();
			app.emit("late-finish", "created");
		} catch (error) {
			app.emit("late-finish", error);
		}
	});
	const child = await created();
	child.post("respond", reply(await child.ready()));
	await checking;
	child.post("cancel");
	await expect(result).resolves.toBeUndefined();
	app.emit("continue");
	const [error] = await finished;
	expect(error).toEqual(new Error("Inactive admission window"));
});

it("最终确认先收起窗口再创建受管资源，不接受额外步骤", async () => {
	const owner = parent();
	const result = withAdmissionWindow(owner, "project", async (ask) => {
		const answer = await ask(step);
		ask.finish();
		expect(children[0].destroyed).toBe(true);
		await expect(ask(step)).rejects.toThrow("Inactive admission step");
		return answer.choice;
	});
	const child = await created();
	const page = await child.ready();
	child.post("respond", reply(page));
	await expect(result).resolves.toBe("text");
});

it.each(["reload", "quit"])("最终确认后仍向注册表交付项目，只有等待中的授权失效：%s", async (cause) => {
	const owner = parent();
	const project = { cwd: "project" };
	const preparing = once(app, "preparing");
	const result = withAdmissionWindow(owner, "project", async (ask) => {
		await ask(step);
		ask.finish();
		app.emit("preparing");
		await once(app, "prepared");
		return project;
	});
	const queued = withAdmissionWindow(owner, "other", (ask) => ask(step));
	const child = await created();
	child.post("respond", reply(await child.ready()));
	await preparing;
	if (cause === "reload") owner.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
	else cancelAdmissionWindows();
	app.emit("prepared");
	await expect(result).resolves.toBe(project);
	await expect(queued).resolves.toBeUndefined();
	expect(children).toHaveLength(1);
});

it("同父串行；取消时不等外部操作，迟到的下一步不接管新窗口", async () => {
	const owner = parent();
	const pending = withAdmissionWindow(owner, "first", async (ask) => {
		await ask(step);
		await once(app, "resume");
		try {
			return await ask(step);
		} finally {
			app.emit("finished");
		}
	});
	const next = withAdmissionWindow(owner, "second", (ask) => ask(step));
	const child = await created();
	const first = await child.ready();
	child.post("respond", reply(first));
	await Promise.resolve();
	expect(children).toHaveLength(1);
	const nextChild = created();
	child.post("cancel");
	await expect(pending).resolves.toBeUndefined();
	const second = await nextChild;
	const page = await second.ready();
	const finished = once(app, "finished");
	app.emit("resume");
	await finished;
	expect(child.webContents.pages).toEqual([first]);
	expect(page.requestId).not.toBe(first.requestId);
	second.post("respond", reply(page));
	await expect(next).resolves.toEqual(reply(page));
});

it.each(["reload", "closed", "crash", "quit", "update"])("父页退出或替换同时终止在途与排队确认：%s", async (cause) => {
	const owner = parent();
	const first = withAdmissionWindow(owner, "first", (ask) => ask(step));
	const second = withAdmissionWindow(owner, "second", (ask) => ask(step));
	const child = await created();
	const page = await child.ready();
	if (cause === "reload") owner.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
	if (cause === "closed") owner.destroy();
	if (cause === "crash") owner.webContents.emit("render-process-gone");
	if (cause === "quit") app.emit("before-quit");
	if (cause === "update") cancelAdmissionWindows();
	child.post("respond", reply(page));
	await expect(Promise.all([first, second])).resolves.toEqual([undefined, undefined]);
	expect(child.destroyed).toBe(true);
	expect(children).toHaveLength(1);
});

it.each(["preload-error", "render-process-gone", "reload", "redirect", "load-error"])(
	"授权页失败不签发并允许重试：%s",
	async (cause) => {
		const owner = parent();
		const result = withAdmissionWindow(owner, "project", (ask) => ask(step));
		const child = await created();
		if (cause === "load-error") child.emit("error", new Error("load error"));
		else if (cause === "redirect") {
			const redirect = new Event("will-redirect", { cancelable: true });
			child.webContents.emit("will-redirect", redirect);
			expect(redirect.defaultPrevented).toBe(true);
		} else {
			await child.ready();
			if (cause === "reload")
				child.webContents.emit("did-start-navigation", { isMainFrame: true, url: `${dev}/admission.html` });
			else child.webContents.emit(cause);
		}
		await expect(result).rejects.toThrow();
		expect(child.destroyed).toBe(true);
		const retry = withAdmissionWindow(owner, "project", (ask) => ask(step));
		const again = await created();
		await again.ready();
		again.destroy();
		await expect(retry).resolves.toBeUndefined();
	},
);

it.each([true, false])("未握手或用户迟迟未确认时阻断并释放窗口，握手=%s", async (ready) => {
	vi.useFakeTimers();
	const result = withAdmissionWindow(parent(), "project", (ask) => ask(step));
	const child = await created();
	if (ready) await child.ready();
	else {
		child.emit("loaded");
		child.post("ready", undefined, { senderFrame: null });
	}
	const failure = expect(result).rejects.toThrow("Admission window unavailable");
	await vi.advanceTimersByTimeAsync(ready ? 300_000 : 30_000);
	await failure;
	expect(child.destroyed).toBe(true);
	expect(vi.getTimerCount()).toBe(0);
});

it("未打包且不走开发服务器时使用构建目录中的文件入口", async () => {
	vi.stubEnv("PI_SQUARE_DESKTOP_DEV_URL", undefined);
	const owner = parent();
	const dist = join(process.cwd(), "dist");
	Object.assign(owner.webContents.mainFrame, {
		url: `${pathToFileURL(join(dist, "renderer/index.html")).href}#/chat`,
	});
	const result = withAdmissionWindow(owner, "project", (ask) => ask(step));
	const child = await created();
	expect(child.webContents.mainFrame.url).toBe(pathToFileURL(join(dist, "renderer/admission.html")).href);
	expect(child.options.webPreferences?.preload).toBe(join(dist, "preload/admission.js"));
	child.post("respond", reply(await child.ready()));
	await expect(result).resolves.toMatchObject({ choice: "text" });
});

it("打包后忽略开发服务器，拒绝外部发起页，仅读取本地入口", async () => {
	app.isPackaged = true;
	const owner = parent();
	await expect(withAdmissionWindow(owner, "project", (ask) => ask(step))).resolves.toBeUndefined();
	expect(children).toHaveLength(0);
	Object.assign(owner.webContents.mainFrame, { url: pathToFileURL(join(root, "renderer/index.html")).href });
	const result = withAdmissionWindow(owner, "project", (ask) => ask(step));
	const child = await created();
	expect(child.webContents.mainFrame.url).toBe(pathToFileURL(join(root, "renderer/admission.html")).href);
	expect(child.options.webPreferences?.preload).toBe(join(root, "preload/admission.js"));
	const page = await child.ready();
	child.post("respond", reply(page));
	await expect(result).resolves.toEqual(reply(page));
});
