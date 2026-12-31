import type { BrowserWindow } from "electron";
import { expect, it, vi } from "vitest";
import { type AdmissionPage, type AdmissionStep, validateAdmissionResponse } from "../../shared/admission-dialog.js";
import { chooseProjectScope } from "./project-authorization.js";

vi.mock("../i18n/index.js", () => ({ mainT: (key: string) => key }));
const target = { cwd: "/work", model: "test/chat", endpoint: "https://example.org" };
const window = { isDestroyed: () => false } as BrowserWindow;
const input = {
	conversation: false,
	localProject: true,
	canChooseTeam: true,
	canPreselect: true,
	resumeOnly: false,
	provision: false,
	nativeDetail: "",
};
function walk(...answers: { choice: string; checked?: boolean; advanced?: boolean }[]) {
	const pages: AdmissionPage[] = [];
	const ask = Object.assign(
		async (step: AdmissionStep) => {
			const ids = { requestId: "r", stepId: String(pages.length) };
			const page = { ...step, ...ids, dark: true, language: "zh" };
			pages.push(page);
			const response = validateAdmissionResponse(page, {
				...ids,
				checked: false,
				advanced: false,
				...answers.shift(),
			});
			if (!response) throw new Error("Unexpected admission step");
			return response;
		},
		{ finish: () => undefined },
	);
	return { pages, result: chooseProjectScope(window, ask, target, input) };
}

it("默认一次确认不打开工具，拒绝隐藏选项、预选 MCP 与高级范围混用及额外字段", async () => {
	const { pages, result } = walk({ choice: "text" });
	expect(await result).toEqual({ customize: false, checked: false });
	expect(pages).toHaveLength(1);
	const reply = { choice: "text", requestId: "r", stepId: "0", checked: true, advanced: false };
	expect(validateAdmissionResponse(pages[0], reply)).toEqual(reply);
	for (const patch of [
		{ advanced: true },
		{ choice: "files" },
		{ choice: "full-access" },
		{ cwd: "/elsewhere" },
		{ stepId: "old" },
	]) {
		expect(validateAdmissionResponse(pages[0], { ...reply, ...patch })).toBeUndefined();
	}
});

it("命令必须独立确认；返回并改选插件不继承文件或后台权限", async () => {
	const { pages, result } = walk(
		{ choice: "files", advanced: true },
		{ choice: "commands", checked: true },
		{ choice: "back" },
		{ choice: "back" },
		{ choice: "connected", advanced: true },
		{ choice: "plugin" },
	);
	expect(await result).toEqual({ customize: true, checked: false, dynamic: { source: "plugin", provision: false } });
	expect(pages[2]).toMatchObject({ kind: "warning", initial: "", checkbox: { checked: false } });
	expect(pages[3]).toMatchObject({ initial: "commands", checkbox: { checked: true } });
	expect(pages[4]).toMatchObject({ initial: "files", advanced: { checked: true } });
});

it("确认前台命令不批准后台执行，拒绝团队仅保留普通项目", async () => {
	const commands = walk({ choice: "files" }, { choice: "commands" }, { choice: "commands" });
	expect(await commands.result).toMatchObject({ files: { checked: false }, edit: true, command: { checked: false } });
	const team = walk({ choice: "team" }, { choice: "decline" });
	expect(await team.result).toEqual({ checked: false, customize: false, teamAllowed: false });
});
