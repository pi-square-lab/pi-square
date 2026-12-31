// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type AdmissionBridge, type AdmissionPage, type AdmissionResponse, validateAdmissionResponse } from "../../shared/admission-dialog";
import { AdmissionApp } from "./AdmissionApp";

const project: AdmissionPage = {
	requestId: "request",
	stepId: "scope",
	kind: "project",
	language: "zh",
	dark: true,
	title: "允许此项目使用所选模型？",
	target: { cwd: "/work/example", model: "test/model", endpoint: "https://example.test/v1" },
	detail: "将发送对话历史。\n模型调用可能产生费用。",
	options: [{ id: "text", label: "仅对话" }, { id: "files", label: "项目文件", next: true }],
	initial: "text",
	checkbox: { label: "预选一个 MCP 工具", checked: false, choices: ["text"] },
	advanced: { label: "自定义模型和上下文", detail: "默认仅使用当前模型。" },
	labels: {
		cancel: "取消", confirm: "确认授权", next: "下一步", project: "项目", model: "模型", service: "服务",
		scope: "授权范围", duration: "仅本次启动有效", waiting: "等待中", back: "返回",
	},
};

function open(initial = project) {
	const user = userEvent.setup();
	let current = initial;
	let receive: ((page: AdmissionPage) => void) | undefined;
	const responses: (AdmissionResponse | "cancelled")[] = [];
	const bridge: AdmissionBridge = {
		onPage(listener) {
			receive = listener;
			listener(current);
			return () => { receive = undefined; };
		},
		respond(value) {
			const valid = validateAdmissionResponse(current, value);
			if (!valid) throw new Error("Invalid response from admission page");
			responses.push(valid);
		},
		cancel() { responses.push("cancelled"); },
	};
	const view = render(<AdmissionApp bridge={bridge} />);
	return {
		user, responses,
		show(next: AdmissionPage) {
			current = next;
			act(() => receive?.(next));
		},
		close() {
			view.unmount();
			expect(receive).toBeUndefined();
		},
	};
}

const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });
const checkbox = (name: string) => screen.getByRole<HTMLInputElement>("checkbox", { name });

afterEach(cleanup);

describe("独立授权窗口", () => {
	it("独立窗口仅用授权桥即可加载页面，用户可键盘切换授权范围并提交", async () => {
		const container = document.createElement("div");
		container.id = "root";
		document.body.append(container);
		const replies: AdmissionResponse[] = [];
		vi.stubGlobal("admission", {
			onPage(listener) {
				listener(project);
				return () => undefined;
			},
			respond(response) { replies.push(response); },
			cancel() { throw new Error("Unexpected cancellation"); },
		} satisfies AdmissionBridge);
		let unmount: (() => void) | undefined;
		try {
			await act(async () => {
				const { admissionRoot } = await import("./entry");
				unmount = () => admissionRoot.unmount();
			});
			const user = userEvent.setup();
			await user.tab();
			expect(document.activeElement).toBe(screen.getByRole("radio", { name: "仅对话" }));
			await user.keyboard("{ArrowRight}");
			expect(screen.getByRole("radio", { name: "项目文件", checked: true })).toBeTruthy();
			await user.tab();
			await user.tab();
			await user.tab();
			expect(document.activeElement).toBe(button("下一步"));
			await user.keyboard("{Enter}");
			expect(replies).toEqual([{ requestId: "request", stepId: "scope", choice: "files", checked: false, advanced: false }]);
		} finally {
			act(() => unmount?.());
			container.remove();
			vi.unstubAllGlobals();
		}
	});
	it("项目默认只需一次确认，入口回车不授权，等候时禁止重复提交但 Esc 仍能取消", async () => {
		const { user, responses, close } = open();
		expect(screen.getByRole("dialog", { name: project.title, description: /模型调用可能产生费用/ })).toBeTruthy();
		expect(document.activeElement).toBe(screen.getByRole("heading", { name: project.title }));
		expect(document.documentElement.dataset.mode).toBe("dark");
		expect(screen.getByText("/work/example")).toBeTruthy();
		expect(screen.getByText("test/model")).toBeTruthy();
		expect(screen.getByText("https://example.test/v1")).toBeTruthy();
		expect(screen.getByRole("radio", { name: "仅对话", checked: true })).toBeTruthy();
		await user.keyboard("{Enter}");
		expect(responses).toEqual([]);
		await user.dblClick(button("确认授权"));
		expect(responses).toEqual([{ requestId: "request", stepId: "scope", choice: "text", checked: false, advanced: false }]);
		expect(button("等待中").disabled).toBe(true);
		expect(screen.getByRole("status").textContent).toBe("等待中");
		await user.keyboard("{Escape}{Escape}");
		expect(responses).toEqual([expect.objectContaining({ choice: "text" }), "cancelled"]);
		expect(screen.queryByRole("dialog")).toBeNull();
		close();
	});

	it("切到项目文件时清除预选 MCP；命令页必须主动选择，返回不携带勾选", async () => {
		const { user, responses, show } = open();
		await user.click(checkbox("预选一个 MCP 工具"));
		await user.click(screen.getByRole("radio", { name: "项目文件" }));
		expect(screen.queryByRole("checkbox", { name: "预选一个 MCP 工具" })).toBeNull();
		await user.click(button("下一步"));
		expect(responses[0]).toMatchObject({ choice: "files", checked: false, advanced: false });
		show({
			...project, kind: "warning", stepId: "commands", title: "允许沙盒命令？", target: undefined,
			initial: "", options: [{ id: "commands", label: "允许执行命令" }, { id: "back", label: "返回" }],
			checkbox: { label: "另允许后台请求", checked: false }, advanced: undefined,
		});
		expect(document.activeElement).toBe(screen.getByRole("heading", { name: "允许沙盒命令？" }));
		expect(screen.queryByRole("radio", { name: "返回" })).toBeNull();
		await user.keyboard("{Enter}");
		expect(button("确认授权").disabled).toBe(true);
		await user.click(screen.getByRole("radio", { name: "允许执行命令" }));
		await user.click(checkbox("另允许后台请求"));
		expect(button("确认授权").disabled).toBe(false);
		await user.click(button("返回"));
		expect(responses[1]).toEqual({ requestId: "request", stepId: "commands", choice: "back", checked: false, advanced: false });
	});

	it("预选 MCP 不能携带高级配置，预选本身触发下一步", async () => {
		const { user, responses } = open();
		await user.click(checkbox("自定义模型和上下文"));
		await user.click(checkbox("预选一个 MCP 工具"));
		expect(screen.queryByRole("checkbox", { name: "自定义模型和上下文" })).toBeNull();
		await user.click(button("下一步"));
		expect(responses[0]).toMatchObject({ choice: "text", checked: true, advanced: false });
	});

	it("返回范围页时仅恢复主进程保留的高级选择，取消勾选后按默认范围确认", async () => {
		const { user, responses } = open({ ...project, advanced: { label: "自定义范围", detail: "当前模型", checked: true } });
		expect(checkbox("自定义范围").checked).toBe(true);
		expect(button("下一步").disabled).toBe(false);
		await user.click(checkbox("自定义范围"));
		await user.click(button("确认授权"));
		expect(responses).toEqual([{ requestId: "request", stepId: "scope", choice: "text", advanced: false, checked: false }]);
	});

	it("高级配置进入模型页，普通复选默认值按新步骤重置，不改变主动作", async () => {
		const { user, responses, show } = open();
		await user.click(checkbox("自定义模型和上下文"));
		await user.click(button("下一步"));
		expect(responses[0]).toMatchObject({ choice: "text", checked: false, advanced: true });
		show({
			...project, stepId: "models", kind: "choice", title: "选择模型", target: undefined,
			initial: "only", options: [{ id: "only", label: "当前模型" }],
			checkbox: { label: "自动压缩", checked: true }, advanced: undefined,
		});
		expect(checkbox("自动压缩").checked).toBe(true);
		await user.click(button("确认授权"));
		expect(responses[1]).toMatchObject({ stepId: "models", choice: "only", checked: true, advanced: false });
	});

	it("普通对话不绘制授权范围单选，直接确认文本会话", async () => {
		const { user, responses } = open({
			...project,
			kind: "conversation",
			title: "启用普通对话？",
			target: { model: "test/model", endpoint: "https://example.test/v1" },
			options: [{ id: "text", label: "仅对话" }],
			checkbox: undefined,
			advanced: undefined,
		});
		expect(screen.queryByRole("radio")).toBeNull();
		expect(screen.queryByText("授权范围")).toBeNull();
		await user.click(button("确认授权"));
		expect(responses).toEqual([{ requestId: "request", stepId: "scope", choice: "text", checked: false, advanced: false }]);
	});

	it("亮色普通对话仅显示主进程提供的纯文本，取消后忽略迟到页面", async () => {
		const detail = "<a href='https://example.test'>details</a>";
		const { user, show, responses } = open({
			...project, kind: "conversation", language: "en", dark: false, title: "Allow conversation?", detail,
			target: { model: "test/model", endpoint: "https://example.test/v1" },
			options: [{ id: "text", label: "Conversation" }], checkbox: undefined, advanced: undefined,
		});
		expect(document.documentElement.dataset.mode).toBe("light");
		expect(document.documentElement.lang).toBe("en");
		expect(document.title).toBe("Allow conversation?");
		expect(screen.getByText(detail)).toBeTruthy();
		expect(screen.queryByRole("link")).toBeNull();
		expect(screen.queryByText("项目")).toBeNull();
		expect(screen.queryByRole("checkbox")).toBeNull();
		await user.click(screen.getByText("取消"));
		show(project);
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(responses).toEqual(["cancelled"]);
	});
});
