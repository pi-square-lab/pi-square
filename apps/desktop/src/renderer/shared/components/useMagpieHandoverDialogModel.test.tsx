// @vitest-environment jsdom
import { magpieHandoverDialogAtom } from "@shared/store/magpie-handover-atoms";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createStore, Provider } from "jotai";
import { afterEach, expect, it, vi } from "vitest";
import { MagpieHandoverDialog } from "./MagpieHandoverDialog";
import { MAGPIE_PLUGIN_NAME } from "./useMagpieHandoverDialogModel";

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

it("首次挂载和窗口重载都不向模型服务领取通知，只有用户主动打开接入指南", async () => {
	const opened: string[] = [];
	let clipboard = "";
	let noticesTaken = 0;
	vi.stubGlobal("piSquare", {
		models: {
			takeMagpieHandoverNotice: async () => {
				noticesTaken++;
				return null;
			},
		},
		shell: { openExternal: (url: string) => opened.push(url) },
	});
	vi.stubGlobal("navigator", {
		clipboard: {
			writeText: async (text: string) => {
				clipboard = text;
			},
		},
	});
	const store = createStore();
	const mount = () =>
		render(
			<Provider store={store}>
				<MagpieHandoverDialog />
			</Provider>,
		);
	mount().unmount();
	mount();
	expect(noticesTaken).toBe(0);
	expect(opened).toEqual([]);
	expect(screen.queryByRole("dialog")).toBeNull();

	act(() => store.set(magpieHandoverDialogAtom, { reason: "guide" }));
	expect(screen.getByRole("dialog", { name: "magpieHandover.guideTitle" })).toBeTruthy();
	expect(screen.getByText("magpieHandover.guideDescription")).toBeTruthy();
	fireEvent.click(screen.getByTitle("magpieHandover.copy"));
	await screen.findByTitle("magpieHandover.copied");
	expect(clipboard).toBe(MAGPIE_PLUGIN_NAME);
	fireEvent.click(screen.getByRole("button", { name: "magpieHandover.guide" }));
	expect(opened).toEqual(["https://github.com/pi-square-lab/magpie-pi-square#readme"]);
	fireEvent.click(screen.getByRole("button", { name: "magpieHandover.close" }));
	await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	expect(store.get(magpieHandoverDialogAtom)).toBeNull();
});
