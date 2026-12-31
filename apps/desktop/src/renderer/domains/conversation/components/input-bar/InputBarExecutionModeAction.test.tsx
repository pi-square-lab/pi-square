// @vitest-environment jsdom
import chat from "@/shared/i18n/locales/zh/chat.json";
import {
	activeSessionAtom,
	currentScenarioAtom,
	defaultConversationCwdAtom,
	type SessionExecutionMode,
	sessionExecutionModeAtom,
} from "@shared/store/atoms";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createInstance } from "i18next";
import { createStore, Provider } from "jotai";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, it, vi } from "vitest";
import { useDefaultExecutionModeSelectorModel } from "../../hooks/useExecutionModeSelectorModel";
import { InputBarExecutionModeAction } from "./InputBarToolbar";

vi.mock("@tanstack/react-router", () => ({ useSearch: () => ({}) }));

const labels = chat.executionModeSelector;
const preferenceKey = "pi-square-session-execution-mode";

function ModeAction({ cwd }: { cwd: string }) {
	const model = useDefaultExecutionModeSelectorModel(cwd);
	return <InputBarExecutionModeAction visible model={model} />;
}

async function setup(cwd: string, unavailable = false) {
	const i18n = createInstance();
	await i18n.init({ lng: "zh", resources: { zh: { chat } } });
	const store = createStore();
	store.set(defaultConversationCwdAtom, "C:/chats");
	// 新建页的全局场景始终是 conversation，选择的项目由输入栏 cwd 指定。
	store.set(currentScenarioAtom, "conversation");
	store.set(sessionExecutionModeAtom, "full-access");
	const host = { authorized: false, created: false, modes: new Map<string, SessionExecutionMode>() };
	vi.stubGlobal("piSquare", {
		session: {
			async prepare() {
				host.authorized = true;
				return { status: "ready", executionMode: "sandbox" };
			},
			async create() {
				host.created = true;
			},
			async setExecutionMode(id: string, mode: SessionExecutionMode) {
				host.modes.set(id, mode);
			},
		},
		config: {
			get: async () => ({
				sandbox: unavailable
					? { status: "unavailable", platform: "win32", reason: "missing_binary" }
					: { status: "available" },
			}),
		},
	});
	render(
		<Provider store={store}>
			<I18nextProvider i18n={i18n}>
				<ModeAction cwd={cwd} />
			</I18nextProvider>
		</Provider>,
	);
	return { store, host, user: userEvent.setup() };
}

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	localStorage.removeItem(preferenceKey);
});

it("本机项目首页和受管历史都可查看限制，键盘关闭后恢复焦点，不申请授权或改写偏好", async () => {
	const { store, host, user } = await setup("C:/work");
	const trigger = screen.getByRole("button", { name: labels.sandbox.label });
	await user.click(trigger);
	const info = screen.getByRole("dialog", { name: labels.sandbox.label });
	expect(within(info).getByText(labels.managedProject)).toBeTruthy();
	expect(within(info).queryByRole("button", { name: labels.fullAccess.label })).toBeNull();
	await user.keyboard("{Escape}");
	await waitFor(() => expect(document.activeElement).toBe(trigger));
	act(() => store.set(activeSessionAtom, {
		cwd: "C:/work", sessionPath: "C:/work/history.pi/session.sqlite", runtimeId: "history",
	}));
	await user.keyboard("{Enter}");
	expect(screen.getByRole("dialog").textContent).toContain(labels.managedProject);
	await user.keyboard("{Escape}");
	expect(store.get(sessionExecutionModeAtom)).toBe("full-access");
	expect(localStorage.getItem(preferenceKey)).toBeNull();
	expect(host.authorized).toBe(false);
	expect(host.created).toBe(false);
	expect(host.modes.size).toBe(0);
});

it("命令沙盒不可用时仍能用键盘查看普通对话的纯文本说明", async () => {
	const { user } = await setup("C:/chats", true);
	await user.tab();
	await user.keyboard(" ");
	const info = screen.getByRole("dialog");
	expect(within(info).getByText(labels.managedConversation)).toBeTruthy();
	expect(within(info).getByText(labels.managedSandboxUnavailable)).toBeTruthy();
	expect(info.textContent).toContain("win32");
	expect(info.textContent).toContain("missing_binary");
});

it("非受管会话仍可通过模式菜单切换执行范围", async () => {
	const { store, host, user } = await setup("C:/work");
	act(() => store.set(activeSessionAtom, {
		cwd: "C:/work", sessionPath: "C:/work/old.jsonl", runtimeId: "old",
	}));
	await user.click(screen.getByRole("button", { name: labels.fullAccess.label }));
	await user.click(screen.getByRole("button", { name: labels.sandbox.label }));
	expect(host.modes.get("old")).toBe("sandbox");
	expect(store.get(sessionExecutionModeAtom)).toBe("sandbox");
	expect(localStorage.getItem(preferenceKey)).toBe("sandbox");
});
