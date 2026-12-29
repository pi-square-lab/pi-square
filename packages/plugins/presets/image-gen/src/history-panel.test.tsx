// @vitest-environment jsdom

import type {
	ConversationState,
	PluginActivityTabContribution,
	PluginCardRendererContribution,
	PluginContext,
	PluginImageRef,
	PluginStorageApi,
} from "@pi-square-lab/plugin-sdk";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const activeConversationState: ConversationState = {
	id: null,
	cwd: null,
	sessionPath: null,
	model: null,
	isStreaming: false,
};

vi.mock("@pi-square-lab/plugin-sdk", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@pi-square-lab/plugin-sdk")>();
	return {
		...actual,
		useActiveConversation: () => activeConversationState,
		useActivityTab: () => ({ cwd: "/project", active: true }),
		usePromptAttachment: () => null,
		useTranslation: () => ({
			t: (key: string, values?: Record<string, unknown>) => {
				if (key === "history.title") return "生图历史";
				if (key === "history.groupCount") return ` (${values?.count})`;
				if (key === "history.groupLabel") return `第 ${values?.index} 组`;
				if (key === "history.empty.noSession") return "未检测到当前会话，先打开一个对话。";
				if (key === "history.empty.hasSession") return "当前会话还没有生图记录。";
				return key;
			},
		}),
	};
});

import imageGenPlugin from "./index";

function createMemoryStorage(
	files: Record<string, string>,
	blobs: Record<string, { url: string; mimeType: string }>,
) {
	const store = new Map(Object.entries(files));
	const visibleKeys = new Set<string>();
	const issuedRefs = new Set<string>();
	const storage = {
		list: async (prefix = "") => {
			const keys = Array.from(store.keys()).filter((key) => key.startsWith(prefix));
			for (const key of keys) visibleKeys.add(key);
			return keys;
		},
		readFile: async (path: string) => store.get(path) ?? null,
		writeFile: async (path: string, content: string) => {
			store.set(path, content);
			return { path, bytes: content.length };
		},
		deleteFile: async (path: string) => {
			store.delete(path);
		},
		putBlob: async () => {
			throw new Error("not implemented");
		},
		readBlob: async () => null,
		getBlobRef: async (id: string) => {
			const blob = blobs[id];
			if (!blob) return null;
			issuedRefs.add(id);
			return { id, url: blob.url, mimeType: blob.mimeType };
		},
		deleteBlob: async () => undefined,
	} as unknown as PluginStorageApi;
	return { storage, visibleKeys, issuedRefs };
}

function mountHistoryTab(storage: PluginStorageApi) {
	let historyTab: PluginActivityTabContribution | undefined;
	let card: PluginCardRendererContribution | undefined;
	let openedPreview: PluginImageRef | null = null;
	const ctx = {
		storage,
		agent: { registerTool: vi.fn(() => ({ dispose() {} })) },
		ui: {
			registerInputAction: vi.fn(() => ({ dispose() {} })),
			registerCardRenderer: (contribution: PluginCardRendererContribution) => {
				card = contribution;
				return { dispose() {} };
			},
			registerActivityTab: vi.fn((contribution: PluginActivityTabContribution) => {
				historyTab = contribution;
				return { dispose() {} };
			}),
			previewImage: (imageRef: PluginImageRef) => {
				openedPreview = imageRef;
			},
		},
	} as unknown as PluginContext;

	imageGenPlugin.activate(ctx);
	if (!historyTab || !card) throw new Error("image-gen contributions were not registered");
	return {
		HistoryPanel: historyTab.component,
		Card: card.component,
		pendingFor: card.pendingFor,
		getOpenedPreview: () => openedPreview,
	};
}

function sessionStorageFixture() {
	const record = (id: string, sessionId?: string) =>
		JSON.stringify({ id, rootId: "own", sessionId, createdAt: "2026-12-06T23:37:41.000Z", mimeType: "image/png" });
	return createMemoryStorage(
		{
			"records/own.json": record("own", "family-A"),
			"records/other.json": record("other", "family-B"),
			"records/unbound.json": record("unbound"),
			"records/alias.json": record("other", "family-A"),
		},
		{
			own: { url: "data:image/png;base64,AAA", mimeType: "image/png" },
			other: { url: "data:image/png;base64,BBB", mimeType: "image/png" },
			unbound: { url: "data:image/png;base64,CCC", mimeType: "image/png" },
		},
	);
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;

beforeEach(() => {
	(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	activeConversationState.id = null;
	activeConversationState.cwd = "/project";
	activeConversationState.sessionPath = null;
	activeConversationState.isStreaming = false;
	if (typeof globalThis.ResizeObserver === "undefined") {
		globalThis.ResizeObserver = class {
			observe() {}
			unobserve() {}
			disconnect() {}
		};
	}
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(async () => {
	if (root) {
		await act(async () => {
			root?.unmount();
		});
		root = null;
	}
	container?.remove();
	container = null;
});

describe("image-gen 宿主会话边界", () => {
	it.each([
		[null, `/sessions/${Buffer.from("family-A").toString("base64url")}.conversation.jsonl`],
		["  ", "C:\\sessions\\2026-01-01_12345678-1234-4123-8123-1234567890ab.jsonl"],
		[" family-A ", null],
	])("没有有效宿主身份时不从路径授权：%s %s", async (id, path) => {
		activeConversationState.id = id;
		activeConversationState.sessionPath = path;
		const { storage, visibleKeys } = sessionStorageFixture();
		const { HistoryPanel } = mountHistoryTab(storage);
		await act(async () => root?.render(<HistoryPanel />));
		expect(container?.textContent).toContain("未检测到当前会话，先打开一个对话。");
		expect(visibleKeys.size).toBe(0);
	});

	it("只展示同会话版本，预览后切换会话和项目不复用原图", async () => {
		activeConversationState.id = "family-A";
		activeConversationState.sessionPath = "managed:family-B";
		const { storage, issuedRefs } = sessionStorageFixture();
		const { HistoryPanel, getOpenedPreview } = mountHistoryTab(storage);
		await act(async () => root?.render(<HistoryPanel />));
		expect(container?.textContent).toContain("第 1 组");
		expect(issuedRefs).toEqual(new Set(["own"]));
		const thumb = container?.querySelector<HTMLButtonElement>("button[title='ui.action.preview']");
		await act(async () => thumb?.click());
		expect(getOpenedPreview()).toMatchObject({ id: "own", url: "data:image/png;base64,AAA" });
		activeConversationState.id = "family-B";
		await act(async () => root?.render(<HistoryPanel />));
		expect(container?.querySelector("img")?.src).toBe("data:image/png;base64,BBB");
		activeConversationState.cwd = "/elsewhere";
		await act(async () => root?.render(<HistoryPanel />));
		expect(container?.textContent).toContain("未检测到当前会话，先打开一个对话。");
		expect(container?.querySelector("img")).toBeNull();
	});

	it("会话撤销后迟到的历史读取不能恢复预览", async () => {
		activeConversationState.id = "family-A";
		const { storage, issuedRefs } = sessionStorageFixture();
		let finish!: (keys: string[]) => void;
		storage.list = () => new Promise((resolve) => {
			finish = resolve;
		});
		const { HistoryPanel } = mountHistoryTab(storage);
		await act(async () => root?.render(<HistoryPanel />));
		activeConversationState.id = null;
		await act(async () => root?.render(<HistoryPanel />));
		await act(async () => finish(["records/own.json"]));
		expect(issuedRefs.size).toBe(0);
		expect(container?.textContent).toContain("未检测到当前会话，先打开一个对话。");
		expect(container?.querySelector("img")).toBeNull();
	});

	it("消息卡从会话记录解析预览，描述符 URL、缓存和改图骨架不能越权", async () => {
		activeConversationState.id = "family-A";
		const { Card, pendingFor } = mountHistoryTab(sessionStorageFixture().storage);
		const descriptor = {
			type: "image-gen:preview",
			payload: { images: [{ id: "own", url: "data:image/png;base64,FORGED" }] },
		};
		const message = { id: "msg", role: "assistant" as const, text: "" };
		const original = HTMLElement.prototype.scrollTo;
		HTMLElement.prototype.scrollTo = vi.fn();
		try {
			await act(async () => root?.render(<Card descriptor={descriptor} message={message} pending={false} />));
			expect(Array.from(container!.querySelectorAll("img"), (img) => img.src)).toEqual(["data:image/png;base64,AAA"]);
			activeConversationState.id = "family-B";
			await act(async () => root?.render(<Card descriptor={descriptor} message={message} pending={false} />));
			expect(container?.querySelector("img")).toBeNull();
			const pending = pendingFor?.({ toolName: "edit_image", args: { sourceImageId: "own" } });
			if (!pending) throw new Error("missing pending card");
			await act(async () => root?.render(<Card descriptor={pending} message={message} pending />));
			expect(container?.querySelector("img")).toBeNull();
		} finally {
			HTMLElement.prototype.scrollTo = original;
		}
	});
});
