// @vitest-environment jsdom
import type { ConversationEvent, PluginContext, PluginPermission } from "@pi-square-lab/plugin-sdk";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ChangeMenuItems } from "../src/components/ChangeMenu";
import { useChangeActions } from "../src/components/useChangeActions";
import { onRefreshSignal } from "../src/git/runtime";
import git from "../src/index";

vi.mock("@pi-square-lab/plugin-sdk", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	useTranslation: () => ({ t: (key: string) => key, locale: "en" }),
}));

afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

function host(sessionRead: boolean, bundled = false) {
	const contributions = new Map<string, string>();
	const register = (slot: string) => ({ id }: { id: string }) => contributions.set(slot, id);
	const ui = {
		registerActivityTab: register("tab"),
		registerHeaderAction: register("header"),
		registerWorkspaceView: register("workspace"),
	};
	const listeners = new Set<(event: ConversationEvent) => void>();
	const on = (listener: (event: ConversationEvent) => void) => {
		if (!sessionRead) throw new Error("Plugin permission denied: agent.session.read");
		listeners.add(listener);
		return { dispose: () => listeners.delete(listener) };
	};
	const revealed: string[] = [];
	const showItemInFolder = async (path: string) => {
		if (!bundled) throw new Error("Official session required");
		revealed.push(path);
	};
	const ctx = {
		ui,
		permissions: { has: (permission: PluginPermission) => permission !== "agent.session.read" || sessionRead },
		conversation: { on },
		official: { shell: { showItemInFolder } },
		gateway: bundled ? { request: vi.fn() } : undefined,
	} as unknown as PluginContext;
	return { ctx, contributions, listeners, revealed, emit: (event: ConversationEvent) => listeners.forEach((fn) => fn(event)) };
}

function ChangeMenu() {
	const { handlers } = useChangeActions("/repo", { staged: [], unstaged: [], conflict: [] });
	return (
		<ChangeMenuItems
			target={{ section: "unstaged", paths: ["src/main.ts"] }}
			handlers={handlers}
			onDone={vi.fn()}
		/>
	);
}

it("未授权会话读取时仍注册面板、顶栏和设置，不订阅回合事件", () => {
	const { ctx, contributions, listeners } = host(false);
	git.activate(ctx);
	expect(listeners.size).toBe(0);
	expect(Object.fromEntries(contributions)).toEqual({ tab: "changes", header: "status", workspace: "settings" });
});

it("市场版授权会话读取后仍在回合结束时刷新", () => {
	vi.useFakeTimers();
	const { ctx, emit } = host(true);
	let refreshed = false;
	const unsubscribe = onRefreshSignal(() => {
		refreshed = true;
	});
	try {
		git.activate(ctx);
		emit({ type: "turn-start" });
		vi.runAllTimers();
		expect(refreshed).toBe(false);
		emit({ type: "turn-end", stopReason: "stop" });
		vi.runAllTimers();
		expect(refreshed).toBe(true);
	} finally {
		unsubscribe();
	}
});

it("随包版可以定位文件，切换到市场版后只保留普通菜单操作", () => {
	const bundled = host(true, true);
	git.activate(bundled.ctx);
	const view = render(<ChangeMenu />);
	fireEvent.click(screen.getByRole("button", { name: /menu.revealIn/ }));
	expect(bundled.revealed).toEqual(["/repo/src/main.ts"]);
	view.unmount();

	const managed = host(true);
	git.activate(managed.ctx);
	render(<ChangeMenu />);
	expect(screen.getByRole("button", { name: "menu.copyPath" })).toBeTruthy();
	expect(screen.queryByRole("button", { name: /menu.revealIn/ })).toBeNull();
	expect(managed.revealed).toEqual([]);
});
