// @vitest-environment jsdom
import { type BackgroundTask, backgroundTasksBySessionAtom, mcpTasksBySessionAtom } from "@shared/store/atoms";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createInstance } from "i18next";
import { createStore, Provider } from "jotai";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import chat from "../../../../shared/i18n/locales/zh/chat.json";
import { ActivityTabActivationContextProvider } from "../registry/activation-context";
import { ActivityPanelContextProvider } from "../registry/context";
import { BackgroundTasksTabPanel } from "./BackgroundTasksTabPanel";

const i18n = createInstance();
const labels = chat.activityPanel.backgroundTasks;
beforeAll(async () => {
	await i18n.init({ lng: "zh", resources: { zh: { chat } } });
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

const command: BackgroundTask = {
	id: "job",
	command: "Get-Location",
	cwd: "project",
	status: "completed",
	outputFile: "",
	tail: "",
	startedAt: 100,
	endedAt: 200,
	exitCode: 0,
	manualOutput: true,
};

function setup(readBackgroundTaskOutput: (runtime: string, id: string) => Promise<string | undefined>) {
	const store = createStore();
	const user = userEvent.setup();
	const update = (runtime: string, tasks: BackgroundTask[]) =>
		store.set(backgroundTasksBySessionAtom, (prev) => new Map(prev).set(runtime, tasks));
	vi.stubGlobal("piSquare", {
		session: {
			readBackgroundTaskOutput,
			clearFinishedBackgroundTasks: async (runtime: string) => update(runtime, []),
			clearFinishedMcpTasks: async () => 0,
		},
	});
	const panel = (runtime: string, visible = true) => (
		<I18nextProvider i18n={i18n}>
			<Provider store={store}>
				<ActivityPanelContextProvider
					value={{ workspace: { id: "project", cwd: "project", runtimeIds: [runtime] }, knowledgeHistory: false }}
				>
					<ActivityTabActivationContextProvider value={visible}>
						<BackgroundTasksTabPanel />
					</ActivityTabActivationContextProvider>
				</ActivityPanelContextProvider>
			</Provider>
		</I18nextProvider>
	);
	const read = () => user.click(screen.getByRole("button", { name: labels.readOutput }));
	return { panel, store, user, update, read };
}

it("后台命令完成后才可手动读取，运行、终止、普通命令与 MCP 不触发查询", async () => {
	const reads: string[] = [];
	const output = "<strong>本机输出</strong>";
	const { store, panel, read, update } = setup(async (runtime, id) => {
		reads.push(`${runtime}:${id}`);
		return output;
	});
	const ordinary: BackgroundTask = { ...command, id: "ordinary", manualOutput: undefined, tail: "已有输出" };
	update("one", [ordinary, { ...command, status: "running" }, { ...command, id: "stopped", status: "killed" }]);
	const mcp = {
		id: "job",
		sessionId: "one",
		serverName: "local",
		toolName: "inspect",
		toolCallId: "tool",
		status: "completed" as const,
		createdAt: new Date(100).toISOString(),
		lastUpdatedAt: new Date(200).toISOString(),
	};
	store.set(mcpTasksBySessionAtom, new Map([["one", [mcp]]]));
	const { rerender } = render(panel("one"));
	expect(screen.getByText("已有输出")).toBeTruthy();
	expect(screen.getByText("local: inspect")).toBeTruthy();
	expect(screen.queryByRole("button", { name: labels.readOutput })).toBeNull();
	act(() => update("one", [ordinary, command]));
	expect(reads).toEqual([]);
	await read();
	expect(await screen.findByText(output)).toBeTruthy();
	expect(reads).toEqual(["one:job"]);
	expect(store.get(backgroundTasksBySessionAtom).get("one")).toEqual([
		ordinary,
		{ ...command, tail: "", outputFile: "" },
	]);
	rerender(panel("one", false));
	rerender(panel("one"));
	expect(screen.queryByText(output)).toBeNull();
	expect(reads).toEqual(["one:job"]);
});

it("运行中的命令转为结果未确认后不显示终止、取回或推算的时长", () => {
	const { panel, update } = setup(async () => "private");
	const task = { ...command, endedAt: undefined, exitCode: undefined };
	update("one", [{ ...task, status: "running" }]);
	render(panel("one"));
	expect(screen.getByRole("button", { name: labels.stop })).toBeTruthy();
	act(() => update("one", [{ ...task, status: "unconfirmed" }]));
	expect(screen.getByText(labels.statusUnconfirmed)).toBeTruthy();
	expect(screen.getByText("—")).toBeTruthy();
	for (const label of [labels.statusRunning, labels.statusFailed, labels.statusKilled]) {
		expect(screen.queryByText(label)).toBeNull();
	}
	expect(screen.queryByRole("button", { name: labels.stop })).toBeNull();
	expect(screen.queryByRole("button", { name: labels.readOutput })).toBeNull();
	act(() => update("one", [{ ...task, status: "unconfirmed", endedAt: task.startedAt + 3000 }]));
	expect(screen.getByText("3 秒")).toBeTruthy();
});

it("失败命令可重试不可用或异常的读取，空字符串表示已取回且没有输出", async () => {
	const results = [undefined, new Error("unavailable"), ""];
	const { panel, user, read, update } = setup(async () => {
		const result = results.shift();
		if (result instanceof Error) throw result;
		return result;
	});
	update("one", [{ ...command, status: "failed", exitCode: 1 }]);
	render(panel("one"));
	await read();
	for (let attempt = 0; attempt < 2; attempt++) {
		expect((await screen.findByRole("alert")).textContent).toBe(labels.outputUnavailable);
		await user.click(screen.getByRole("button", { name: labels.retry }));
	}
	expect(await screen.findByText(labels.noOutput)).toBeTruthy();
	expect(screen.queryByRole("alert")).toBeNull();
});

it("切换同 ID 任务或清除已结束任务后不显示迟到输出", async () => {
	const pending = new Map<string, (text: string) => void>();
	const { panel, read, user, update } = setup(
		(runtime, id) => new Promise((resolve) => pending.set(`${runtime}:${id}`, resolve)),
	);
	update("one", [command]);
	update("two", [command]);
	const { rerender } = render(panel("one"));
	await read();
	expect(screen.getByRole("button", { name: labels.readingOutput }).hasAttribute("disabled")).toBe(true);
	rerender(panel("two"));
	await read();
	await act(async () => pending.get("one:job")!("原会话输出"));
	expect(screen.queryByText("原会话输出")).toBeNull();
	await user.click(screen.getByRole("button", { name: /清除已结束/ }));
	expect(screen.getByText(labels.empty)).toBeTruthy();
	act(() => update("two", [command]));
	await act(async () => pending.get("two:job")!("已清除的输出"));
	expect(screen.queryByText("已清除的输出")).toBeNull();
	expect(screen.getByRole("button", { name: labels.readOutput })).toBeTruthy();
});
