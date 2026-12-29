import { describe, expect, it } from "vitest";
import {
	type AutomationDraft,
	automationDraftFrom,
	automationDraftToInput,
	automationDraftToPatch,
	canSubmitAutomationDraft,
	emptyAutomationDraft,
} from "./automation-draft";

const defaults = { conversationCwd: "C:/default", now: 0 };

function draftWith(patch: Partial<AutomationDraft>): AutomationDraft {
	return { ...emptyAutomationDraft(defaults), ...patch };
}

describe("automation draft title", () => {
	it("lets a new task be created with only a prompt and titles it from the prompt's first line", () => {
		const draft = draftWith({ prompt: "\n  Summarize today's commits  \nThen email me" });
		expect(canSubmitAutomationDraft(draft)).toBe(true);
		expect(automationDraftToInput(draft).name).toBe("Summarize today's commits");
	});

	it("skips the leading skill token, falls back to the skill name, and truncates long lines", () => {
		expect(automationDraftToInput(draftWith({ prompt: "@skill:review Check open PRs" })).name).toBe("Check open PRs");
		expect(automationDraftToInput(draftWith({ prompt: "@skill:review " })).name).toBe("review");
		expect(automationDraftToInput(draftWith({ prompt: "长".repeat(50) })).name).toBe(`${"长".repeat(40)}…`);
	});

	it("keeps an explicit title and still requires a prompt", () => {
		expect(automationDraftToInput(draftWith({ name: "  Daily  ", prompt: "Summarize" })).name).toBe("Daily");
		expect(canSubmitAutomationDraft(draftWith({ name: "Daily", prompt: "   " }))).toBe(false);
	});
});

describe("自动化通知", () => {
	it.each([
		{ notifyClaw: true },
		{ notification: { webhookIds: ["target"], when: "always" as const, template: "{{reply}}" } },
	])("不允许含外发配置的任务提交或静默丢弃配置：%j", (source) => {
		const draft = automationDraftFrom({ ...source, prompt: "Summarize" }, defaults);
		expect(canSubmitAutomationDraft(draft)).toBe(false);
		expect(() => automationDraftToInput(draft)).toThrow();
		expect(() => automationDraftToPatch(draft)).toThrow();
		const disabled = { ...draft, notifyEnabled: false, notifyClaw: false };
		expect(canSubmitAutomationDraft(disabled)).toBe(true);
		expect(automationDraftToPatch(disabled)).toMatchObject({ notification: null, notifyClaw: false });
	});
});
