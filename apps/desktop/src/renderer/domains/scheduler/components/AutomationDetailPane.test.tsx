// @vitest-environment jsdom

import type { AutomationTaskInput, AutomationTaskPatch } from "@preload/api";
import { i18n, initI18n } from "@shared/i18n";
import { defaultConversationCwdAtom, type ScheduledTask, scheduledTasksAtom } from "@shared/store/atoms";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createStore, Provider } from "jotai";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { automationDraftFrom } from "../automation-draft";
import { AutomationDetailPane } from "./AutomationDetailPane";
import { SchedulerTaskFields } from "./SchedulerTaskFields";

const task: ScheduledTask = {
	id: "daily",
	name: "Daily",
	prompt: "Summarize",
	schedule: { kind: "daily", hour: 9, minute: 0 },
	runTarget: { mode: "new-session", projectCwd: "C:/workspace" },
	enabled: false,
	createdAt: 1,
	updatedAt: 1,
	lastRunAt: null,
	lastRunStatus: null,
};
let saved: ScheduledTask;
let endpointsRead: boolean;
const label = i18n.getFixedT(null, "automation");

beforeEach(() => {
	saved = task;
	endpointsRead = false;
	vi.stubGlobal("piSquare", {
		scheduler: {
			createTask: async (input: AutomationTaskInput) => ({ ...task, ...input }),
			updateTask: async (id: string, patch: AutomationTaskPatch) => {
				if (id !== saved.id) throw new Error("Unknown task");
				const { notification, model, ...fields } = patch;
				saved = {
					...saved,
					...fields,
					notification: notification === null ? undefined : (notification ?? saved.notification),
					model: model === null ? undefined : (model ?? saved.model),
				};
			},
			onTaskEvent: () => () => {},
			getTasks: async () => [saved],
			getRecords: async () => [],
		},
		webhook: {
			list: async () => {
				endpointsRead = true;
				return [];
			},
		},
		models: { get: async () => ({ providers: {} }) },
	});
	initI18n();
});

afterEach(() => {
	vi.unstubAllGlobals();
});

it("新建和普通编辑没有外发入口，不查询通知端点", async () => {
	const user = userEvent.setup();
	const store = createStore();
	store.set(defaultConversationCwdAtom, task.runTarget.projectCwd);
	const props = { onClose: vi.fn(), onCreated: vi.fn() };
	const { rerender } = render(
		<Provider store={store}>
			<AutomationDetailPane {...props} pane={{ kind: "create", key: 1, draft: { prompt: task.prompt } }} />
		</Provider>,
	);
	expect(screen.queryByText(label("form.notify"))).toBeNull();
	expect(screen.queryByText(label("form.notifyClaw"))).toBeNull();
	await user.click(screen.getByRole("button", { name: label("detail.create") }));
	await waitFor(() => expect(store.get(scheduledTasksAtom)).toMatchObject([{ prompt: task.prompt }]));
	const [created] = store.get(scheduledTasksAtom);
	expect(created).not.toHaveProperty("notification");
	expect(created).not.toHaveProperty("notifyClaw");
	rerender(
		<Provider store={store}>
			<AutomationDetailPane {...props} pane={{ kind: "task", task: created }} />
		</Provider>,
	);
	expect(screen.queryByText(label("form.sectionNotify"))).toBeNull();
	expect(endpointsRead).toBe(false);
});

it("存量外发配置须逐项关闭；放弃恢复配置，保存才提交清除补丁", async () => {
	const user = userEvent.setup();
	const existing = {
		...task,
		notification: { webhookIds: ["endpoint"], when: "always" as const, template: "{{reply}}" },
		notifyClaw: true,
	};
	saved = existing;
	const store = createStore();
	render(
		<Provider store={store}>
			<AutomationDetailPane pane={{ kind: "task", task: existing }} onClose={vi.fn()} onCreated={vi.fn()} />
		</Provider>,
	);
	const webhook = () => screen.getByRole("switch", { name: label("form.notify") });
	const claw = () => screen.getByRole("switch", { name: label("form.notifyClaw") });
	const save = () => screen.getByRole("button", { name: label("detail.save") });
	await user.type(screen.getByRole("textbox", { name: label("form.name") }), " report");
	expect(save().hasAttribute("disabled")).toBe(true);
	expect(screen.getByText(label("form.notifyUnsupported"))).toBeInstanceOf(HTMLElement);
	expect(screen.queryByText(label("form.notifyTemplate"))).toBeNull();
	await user.click(webhook());
	expect(screen.queryByText(label("form.notify"))).toBeNull();
	expect(save().hasAttribute("disabled")).toBe(true);
	await user.click(claw());
	expect(screen.queryByText(label("form.sectionNotify"))).toBeNull();
	await user.click(screen.getByRole("button", { name: label("detail.discard") }));
	expect(saved).toEqual(existing);
	await user.click(claw());
	await user.click(webhook());
	await user.click(save());
	await waitFor(() => expect(store.get(scheduledTasksAtom)).toEqual([{ ...task, notifyClaw: false }]));
	expect(endpointsRead).toBe(false);
});

it("在编辑期间收到新的外发配置，保留标题输入并要求用户确认关闭", async () => {
	const user = userEvent.setup();
	const panel = (current: ScheduledTask) => (
		<Provider>
			<AutomationDetailPane pane={{ kind: "task", task: current }} onClose={vi.fn()} onCreated={vi.fn()} />
		</Provider>
	);
	const { rerender } = render(panel(task));
	await user.type(screen.getByRole("textbox", { name: label("form.name") }), " report");
	saved = { ...task, notifyClaw: true };
	rerender(panel(saved));
	const save = screen.getByRole("button", { name: label("detail.save") });
	expect(save.hasAttribute("disabled")).toBe(true);
	await user.click(screen.getByRole("switch", { name: label("form.notifyClaw") }));
	await user.click(save);
	await waitFor(() => expect(saved).toMatchObject({ name: "Daily report", notifyClaw: false }));
});

it("审批表单无权更改 Claw 时提示先去自动化关闭", () => {
	const value = automationDraftFrom({ ...task, notifyClaw: true }, { conversationCwd: task.runTarget.projectCwd, now: 0 });
	render(<Provider><SchedulerTaskFields value={value} onChange={vi.fn()} showClaw={false} /></Provider>);
	expect(screen.queryByRole("switch", { name: label("form.notifyClaw") })).toBeNull();
	expect(screen.getByText(label("form.notifyClawApproval"))).toBeInstanceOf(HTMLElement);
});
