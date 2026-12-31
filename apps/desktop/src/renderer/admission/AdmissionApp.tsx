import { useShortcutScope } from "@shared/shortcuts";
import { applyTheme } from "@shared/theme/apply";
import { DEFAULT_THEME_ID } from "@shared/theme/themes";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { AdmissionBridge, AdmissionPage } from "../../shared/admission-dialog";
import { AdmissionView } from "./AdmissionView";

export function AdmissionApp({ bridge }: { bridge: AdmissionBridge }) {
	const [page, setPage] = useState<AdmissionPage>();
	const closing = useRef(false);
	function cancel() {
		if (closing.current) return;
		closing.current = true;
		bridge.cancel();
		setPage(undefined);
	}
	useShortcutScope({
		id: "modal:admission",
		kind: "modal",
		exclusive: true,
		bindings: [{ key: "escape", run: cancel }],
	});
	useEffect(() => {
		return bridge.onPage((next) => {
			if (!closing.current) setPage(next);
		});
	}, [bridge]);

	// 同一窗口内的下一步必须重新初始化焦点和所有勾选，不沿用前一步的授权。
	return page ? (
		<AdmissionForm
			key={`${page.requestId}:${page.stepId}`}
			page={page}
			onCancel={cancel}
			onRespond={(response) => {
				if (!closing.current) bridge.respond(response);
			}}
		/>
	) : null;
}

interface AdmissionFormProps {
	page: AdmissionPage;
	onCancel: () => void;
	onRespond: AdmissionBridge["respond"];
}

function AdmissionForm({ page, onCancel, onRespond }: AdmissionFormProps) {
	const [choice, setChoice] = useState(page.initial);
	const [checked, setChecked] = useState(page.checkbox?.checked ?? false);
	const [advanced, setAdvanced] = useState(page.advanced?.checked ?? false);
	const [waiting, setWaiting] = useState(false);
	const submitted = useRef(false);
	const title = useRef<HTMLHeadingElement>(null);
	useLayoutEffect(() => {
		document.documentElement.lang = page.language;
		document.title = page.title;
		applyTheme(page.dark ? "dark" : "light", DEFAULT_THEME_ID);
		title.current?.focus();
	}, [page.dark, page.language, page.title]);

	const options = page.options.filter((option) => option.id !== "back");
	const selected = options.find((option) => option.id === choice && choice !== "");
	const canGoBack = page.options.some((option) => option.id === "back");
	const checkbox = page.kind === "conversation" || (page.checkbox?.choices && !page.checkbox.choices.includes(choice))
		? undefined
		: page.checkbox;
	// 预选 MCP 使用单独的模型与上下文绑定，不能组合高级授权。
	const preselectedMcp = page.kind === "project" && !!checkbox && checked;
	const custom = preselectedMcp || page.kind === "conversation" ? undefined : page.advanced;
	const next = selected?.next || preselectedMcp || advanced;

	function respond(back: boolean) {
		if (submitted.current || (back ? !canGoBack : !selected)) return;
		submitted.current = true;
		setWaiting(true);
		onRespond({
			requestId: page.requestId,
			stepId: page.stepId,
			choice: back ? "back" : choice,
			checked: !back && !!checkbox && checked,
			advanced: !back && !!custom && advanced,
		});
	}

	return (
		<AdmissionView
			page={page}
			titleRef={title}
			options={options}
			choice={choice}
			onChange={(id) => {
				setChoice(id);
				if (page.checkbox?.choices && !page.checkbox.choices.includes(id)) setChecked(false);
			}}
			checkbox={checkbox && {
				label: checkbox.label,
				checked,
				onChange(value) {
					setChecked(value);
					if (page.kind === "project" && value) setAdvanced(false);
				},
			}}
			advanced={custom && { ...custom, checked: advanced, onChange: setAdvanced }}
			waiting={waiting}
			action={next ? page.labels.next : page.labels.confirm}
			onConfirm={selected ? () => respond(false) : undefined}
			onBack={canGoBack ? () => respond(true) : undefined}
			onCancel={onCancel}
		/>
	);
}
