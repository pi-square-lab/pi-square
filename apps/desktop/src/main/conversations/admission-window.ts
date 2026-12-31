import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { app, BrowserWindow, type IpcMainEvent, nativeTheme, screen, type WebFrameMain } from "electron";
import {
	type AdmissionPage,
	type AdmissionResponse,
	type AdmissionStep,
	validateAdmissionResponse,
} from "../../shared/admission-dialog.js";
import { getAppLanguage } from "../i18n/index.js";
import { isQuitCleanupStarted } from "../quit-cleanup.js";

/** 最后一步通过后，在签发租约或准备目录之前调用 finish 结束交互。 */
export type AdmissionAsk = ((step: AdmissionStep) => Promise<AdmissionResponse>) & { finish: () => void };
type Run<T> = (ask: AdmissionAsk) => Promise<T>;
const queues = new Map<BrowserWindow, ReturnType<typeof createQueue>>();

function entries() {
	const root = app.isPackaged ? app.getAppPath() : join(process.cwd(), "dist");
	const dev = !app.isPackaged && process.env.PI_SQUARE_DESKTOP_DEV_URL;
	if (dev && !/^http:\/\/127\.0\.0\.1:\d+$/.test(dev)) throw new Error("Invalid admission renderer origin");
	const renderer = (name: string) => pathToFileURL(join(root, "renderer", name)).href;
	return {
		parent: dev ? `${dev}/` : renderer("index.html"),
		child: dev ? `${dev}/admission.html` : renderer("admission.html"),
		preload: join(root, "preload/admission.js"),
	};
}

// 排队项属于发起时的主文档而非可跨重载复用的 BrowserWindow。只要换页，整队失效。
function createQueue(parent: BrowserWindow) {
	const contents = parent.webContents;
	const frame = contents.mainFrame;
	const target = entries();
	const lifetime = new AbortController();
	function cancel() {
		lifetime.abort();
	}
	function navigate(details: { isMainFrame: boolean; isSameDocument: boolean }) {
		if (details.isMainFrame && !details.isSameDocument) cancel();
	}
	parent.on("closed", cancel);
	contents.on("destroyed", cancel);
	contents.on("render-process-gone", cancel);
	contents.on("did-start-navigation", navigate);
	app.on("before-quit", cancel);
	return {
		target,
		cancel,
		signal: lifetime.signal,
		tail: Promise.resolve(),
		current: () =>
			!lifetime.signal.aborted &&
			!isQuitCleanupStarted() &&
			!parent.isDestroyed() &&
			!contents.isDestroyed() &&
			!contents.isLoadingMainFrame() &&
			contents.mainFrame === frame &&
			!frame.detached &&
			frame.url.split("#")[0] === target.parent,
		dispose() {
			parent.off("closed", cancel);
			contents.off("destroyed", cancel);
			contents.off("render-process-gone", cancel);
			contents.off("did-start-navigation", navigate);
			app.off("before-quit", cancel);
		},
	};
}

/** 更新重启会在 before-quit 之前等待 Runtime 退出，不能让它等待用户确认。 */
export function cancelAdmissionWindows() {
	for (const queue of queues.values()) queue.cancel();
}

export async function withAdmissionWindow<T>(parent: BrowserWindow, cwd: string, run: Run<T>): Promise<T | undefined> {
	if (isQuitCleanupStarted() || parent.isDestroyed() || parent.webContents.isDestroyed()) return;
	const queue = queues.get(parent) ?? createQueue(parent);
	queues.set(parent, queue);
	const result = queue.tail.then(() => (queue.current() ? present(parent, queue, cwd, run) : undefined));
	// 后续请求只等待窗口释放。当前请求的失败仍原样交给调用者。
	const released = result.then(
		() => undefined,
		() => undefined,
	);
	queue.tail = released;
	try {
		return await result;
	} finally {
		if (queue.tail === released) {
			queues.delete(parent);
			queue.dispose();
		}
	}
}

function createChild(parent: BrowserWindow, preload: string, kind: AdmissionStep["kind"]) {
	const { workArea } = screen.getDisplayMatching(parent.getBounds());
	const zoomFactor = parent.webContents.getZoomFactor();
	return new BrowserWindow({
		parent,
		modal: true,
		show: false,
		frame: false,
		width: Math.min(workArea.width, Math.round(520 * zoomFactor)),
		height: Math.min(workArea.height, Math.round((kind === "conversation" ? 380 : 660) * zoomFactor)),
		resizable: false,
		minimizable: false,
		maximizable: false,
		fullscreenable: false,
		backgroundColor: nativeTheme.shouldUseDarkColors ? "#161616" : "#f5f5f7",
		webPreferences: {
			preload,
			partition: "admission",
			zoomFactor,
			sandbox: true,
			contextIsolation: true,
			nodeIntegration: false,
			webviewTag: false,
			devTools: false,
		},
	});
}

async function present<T>(parent: BrowserWindow, queue: ReturnType<typeof createQueue>, cwd: string, run: Run<T>) {
	const { target, signal } = queue;
	let child: BrowserWindow | undefined;
	let loading = false;
	const requestId = randomUUID();
	let navigating = false;
	let visible = false;
	let finished = false;
	let ended = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let pending:
		| {
				page: AdmissionPage;
				resolve: (value: AdmissionResponse) => void;
				reject: (error: Error) => void;
		  }
		| undefined;
	function notify(visible: boolean) {
		if (queue.current()) parent.webContents.send("pi-square:session:admission-visibility", { cwd, visible });
	}
	function trusted(event: IpcMainEvent) {
		if (!child || child.isDestroyed()) return false;
		const contents = child.webContents;
		const frame = event.senderFrame;
		return (
			!ended &&
			queue.current() &&
			!contents.isDestroyed() &&
			event.sender === contents &&
			frame &&
			frame === contents.mainFrame &&
			!frame.detached &&
			frame.url === target.child
		);
	}
	// 取消不能等待 run 中的异步工具发现结束，也不能让其迟到的结果再开一个步骤。
	let interrupt: (error?: Error) => void;
	const interrupted = new Promise<undefined>((resolve, reject) => {
		interrupt = (error) => {
			if (ended) return;
			ended = true;
			if (error) reject(error);
			else resolve(undefined);
		};
	});
	const cancel = () => interrupt();
	const fail = () => interrupt(new Error("Admission window unavailable"));
	function arm(milliseconds: number) {
		clearTimeout(timer);
		timer = setTimeout(fail, milliseconds);
	}
	let readyFrame: WebFrameMain | undefined;
	function respond(event: IpcMainEvent, raw: unknown) {
		if (!visible || !pending || !trusted(event) || event.senderFrame !== readyFrame) return;
		const response = validateAdmissionResponse(pending.page, raw);
		if (!response) return;
		pending.resolve(response);
		pending = undefined;
	}
	function closeWindow() {
		ended = true;
		clearTimeout(timer);
		signal.removeEventListener("abort", cancel);
		pending?.reject(new Error("Admission window closed"));
		if (child && !child.isDestroyed()) {
			const { ipc } = child.webContents;
			ipc.removeAllListeners("pi-square:admission:ready");
			ipc.removeAllListeners("pi-square:admission:respond");
			ipc.removeAllListeners("pi-square:admission:cancel");
			child.destroy();
		}
		if (visible) notify(false);
	}
	function finish() {
		if (ended || pending || !visible || !queue.current() || !child || child.isDestroyed())
			throw new Error("Inactive admission window");
		// 从这里起 run 可能已持有目录或租约，必须把结果交给注册表接收或释放。
		finished = true;
		closeWindow();
	}
	async function ask(step: AdmissionStep) {
		if (ended || loading || pending || !queue.current()) throw new Error("Inactive admission step");
		// 目标、模型和凭据均由 run 预检；只有真正需要用户确认时才加载专用页面。
		if (!child) {
			loading = true;
			child = createChild(parent, target.preload, step.kind);
			await Promise.race([load(child), interrupted]);
			loading = false;
		}
		const dialog = child;
		return new Promise<AdmissionResponse>((resolve, reject) => {
			if (ended || !queue.current() || dialog.isDestroyed()) throw new Error("Inactive admission step");
			const contents = dialog.webContents;
			if (
				contents.isDestroyed() ||
				!readyFrame ||
				contents.mainFrame !== readyFrame ||
				readyFrame.detached ||
				readyFrame.url !== target.child
			)
				throw new Error("Inactive admission step");
			const page = {
				...step,
				requestId,
				stepId: randomUUID(),
				dark: nativeTheme.shouldUseDarkColors,
				language: getAppLanguage(),
			};
			pending = { page, resolve, reject };
			arm(5 * 60_000);
			contents.send("pi-square:admission:page", page);
			if (!visible) {
				visible = true;
				dialog.show();
				notify(true);
			}
		});
	}
	async function load(child: BrowserWindow) {
		const contents = child.webContents;
		const ipc = contents.ipc;
		// Renderer 的订阅可能先于 did-finish-load；按两者都成功时的主帧固定整次确认。
		const ready = new Promise<void>((resolve) => {
			ipc.on("pi-square:admission:ready", (event) => {
				if (readyFrame || !trusted(event)) return;
				readyFrame = contents.mainFrame;
				resolve();
			});
		});
		child.once("closed", cancel);
		contents.once("render-process-gone", fail);
		contents.once("preload-error", fail);
		contents.setWindowOpenHandler(() => ({ action: "deny" }));
		contents.on("will-frame-navigate", (event) => event.preventDefault());
		contents.on("will-redirect", (event) => {
			event.preventDefault();
			fail();
		});
		contents.on("did-start-navigation", (details) => {
			if (!details.isMainFrame) return;
			if (navigating || readyFrame || details.url !== target.child) return fail();
			navigating = true;
		});
		ipc.on("pi-square:admission:respond", respond);
		ipc.on("pi-square:admission:cancel", (event) => {
			if (trusted(event)) cancel();
		});
		arm(30_000);
		await Promise.all([child.loadURL(target.child), ready]);
	}
	try {
		signal.addEventListener("abort", cancel, { once: true });
		const result = await Promise.race([interrupted, run(Object.assign(ask, { finish }))]);
		return finished || (!ended && queue.current()) ? result : undefined;
	} finally {
		if (!finished) closeWindow();
	}
}
