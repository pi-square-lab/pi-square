export interface AdmissionStep {
	kind: "project" | "conversation" | "choice" | "warning";
	title: string;
	detail: string;
	target?: { cwd?: string; model: string; endpoint: string };
	options: { id: string; label: string; next?: boolean }[];
	initial: string;
	checkbox?: { label: string; checked: boolean; choices?: string[] };
	advanced?: { label: string; detail: string; checked?: boolean };
	labels: {
		cancel: string;
		confirm: string;
		next: string;
		project: string;
		model: string;
		service: string;
		scope: string;
		duration: string;
		waiting: string;
		back: string;
	};
}

export type AdmissionPage = AdmissionStep & { requestId: string; stepId: string; dark: boolean; language: string };
export interface AdmissionResponse {
	requestId: string;
	stepId: string;
	choice: string;
	checked: boolean;
	advanced: boolean;
}
export interface AdmissionBridge {
	onPage(listener: (page: AdmissionPage) => void): () => void;
	respond(response: AdmissionResponse): void;
	cancel(): void;
}

/** 只接受本页实际展示过的候选；隐藏项和上一步的答复不能扩大授权。 */
export function validateAdmissionResponse(page: AdmissionPage, raw: unknown): AdmissionResponse | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).length !== 5) return;
	const { requestId, stepId, choice, checked, advanced } = raw as Partial<AdmissionResponse>;
	if (
		requestId !== page.requestId ||
		stepId !== page.stepId ||
		typeof choice !== "string" ||
		!page.options.some((option) => option.id === choice) ||
		typeof checked !== "boolean" ||
		typeof advanced !== "boolean" ||
		(checked && (!page.checkbox || (page.checkbox.choices && !page.checkbox.choices.includes(choice)))) ||
		(advanced && (!page.advanced || (page.kind === "project" && checked))) ||
		(choice === "back" && (checked || advanced))
	)
		return;
	return { requestId, stepId, choice, checked, advanced };
}
