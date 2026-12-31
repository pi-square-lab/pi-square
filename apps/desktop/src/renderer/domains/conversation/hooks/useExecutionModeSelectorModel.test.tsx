// @vitest-environment jsdom
import { activeSessionAtom, sessionExecutionModeAtom } from "@shared/store/atoms";
import { act, renderHook, waitFor } from "@testing-library/react";
import { getDefaultStore } from "jotai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useDefaultExecutionModeSelectorModel, useExecutionModeSelectorModel } from "./useExecutionModeSelectorModel";

vi.mock("@tanstack/react-router", () => ({ useSearch: () => ({}) }));

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

describe("执行模式选择器", () => {
	beforeEach(() => {
		(window as unknown as { piSquare: unknown }).piSquare = {
			config: { get: vi.fn(async () => ({ sandbox: { status: "available" } })) },
		};
	});

	it("普通首页与本机受管会话固定显示沙盒，不能切换完全访问或修改偏好", async () => {
		const store = getDefaultStore();
		const previous = store.get(activeSessionAtom);
		const mode = store.get(sessionExecutionModeAtom);
		store.set(activeSessionAtom, null);
		store.set(sessionExecutionModeAtom, "full-access");
		const { result, unmount } = renderHook(() => useDefaultExecutionModeSelectorModel());
		try {
			expect(result.current.selectedOption.mode).toBe("sandbox");
			expect(result.current.disabled).toBe(true);
			expect(result.current.options).toEqual([]);
			act(() => store.set(activeSessionAtom, {
				cwd: "C:/work", sessionPath: "C:/work/record.pi/session.sqlite", runtimeId: "record",
			}));
			await waitFor(() => expect(result.current.selectedOption.mode).toBe("sandbox"));
			expect(result.current.disabled).toBe(true);
			act(() => result.current.onSelect("full-access"));
			expect(result.current.selectedOption.mode).toBe("sandbox");
			expect(store.get(sessionExecutionModeAtom)).toBe("full-access");
		} finally {
			unmount();
			store.set(activeSessionAtom, previous);
			store.set(sessionExecutionModeAtom, mode);
		}
	});

	it("远程项目如实显示完全访问，沙盒选项禁用并说明原因，点了也不会去切换", async () => {
		// 主进程会把远程会话固定为完全访问；界面若仍显示「沙盒」，用户以为受保护而实际没有。
		const onSelectMode = vi.fn();
		const { result } = renderHook(() =>
			useExecutionModeSelectorModel({
				cwd: "ssh://host-1/srv/app",
				mode: "sandbox",
				isStreaming: false,
				onSelectMode,
			}),
		);
		await waitFor(() => expect(result.current.selectedOption.mode).toBe("full-access"));

		const sandbox = result.current.options.find((option) => option.mode === "sandbox");
		expect(sandbox).toMatchObject({
			disabled: true,
			selected: false,
			title: "executionModeSelector.sandboxUnavailableRemote",
		});

		act(() => result.current.onSelect("sandbox"));
		expect(onSelectMode).not.toHaveBeenCalled();
	});

	it("受管远程会话只显示逐次审批的目录查询，不切换权限；旧远程记录仍为完全访问", async () => {
		const store = getDefaultStore();
		const previous = store.get(activeSessionAtom);
		const mode = store.get(sessionExecutionModeAtom);
		const session = { cwd: "ssh://host/srv/App", runtimeId: "record", sessionPath: "C:\\test\\record.pi\\session.sqlite" };
		store.set(activeSessionAtom, session);
		store.set(sessionExecutionModeAtom, "sandbox");
		const { result, unmount } = renderHook(() => useDefaultExecutionModeSelectorModel());
		try {
			expect(result.current.selectedOption.label).toBe("executionModeSelector.remoteRead.label");
			expect(result.current.disabled).toBe(true);
			act(() => result.current.onSelect("full-access"));
			expect(store.get(sessionExecutionModeAtom)).toBe("sandbox");
			act(() => store.set(activeSessionAtom, { ...session, sessionPath: "old.jsonl" }));
			await waitFor(() => expect(result.current.selectedOption.mode).toBe("full-access"));
		} finally {
			unmount();
			store.set(activeSessionAtom, previous);
			store.set(sessionExecutionModeAtom, mode);
		}
	});

	it("本地项目照常可以在两种模式间切换", async () => {
		const onSelectMode = vi.fn();
		const { result } = renderHook(() =>
			useExecutionModeSelectorModel({ cwd: "/work/app", mode: "sandbox", isStreaming: false, onSelectMode }),
		);
		await waitFor(() => expect(result.current.selectedOption.mode).toBe("sandbox"));
		expect(result.current.options.every((option) => !option.disabled)).toBe(true);

		act(() => result.current.onSelect("full-access"));
		await waitFor(() => expect(onSelectMode).toHaveBeenCalledWith("full-access"));
	});
});
