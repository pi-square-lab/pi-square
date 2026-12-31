import { type BrowserWindow, dialog } from "electron";
import type { AdmissionStep } from "../../shared/admission-dialog.js";
import type { AdmissionAsk } from "../conversations/admission-window.js";
import { mainT } from "../i18n/index.js";

function labels() {
	return {
		cancel: mainT("runtime.cancelManagedProject"),
		confirm: mainT("admission.confirm"),
		next: mainT("admission.next"),
		project: mainT("admission.project"),
		model: mainT("admission.model"),
		service: mainT("admission.service"),
		scope: mainT("admission.scope"),
		duration: mainT("admission.duration"),
		waiting: mainT("admission.waiting"),
		back: mainT("admission.back"),
	};
}

/** 专项启动继续用原生消息框。只有适配层知道按钮顺序，业务层只接收语义化选项。 */
export async function projectChoice(
	window: BrowserWindow,
	ask: AdmissionAsk | undefined,
	step: {
		title: string;
		detail: string;
		options: AdmissionStep["options"];
		initial: string;
		warning?: boolean;
		checkbox?: AdmissionStep["checkbox"];
		back?: boolean;
	},
) {
	if (window.isDestroyed()) return;
	if (ask) {
		const options = step.options.filter(({ id }) => id !== "cancel");
		if (step.back) options.push({ id: "back", label: mainT("admission.back") });
		return ask({
			kind: step.warning ? "warning" : "choice",
			title: step.title,
			detail: step.detail,
			options,
			initial: step.initial === "cancel" ? "" : step.initial,
			checkbox: step.checkbox,
			labels: labels(),
		});
	}
	const index = (id: string) => step.options.findIndex((option) => option.id === id);
	const { response, checkboxChecked } = await dialog.showMessageBox(window, {
		type: step.warning ? "warning" : "question",
		message: step.title,
		detail: step.detail,
		buttons: step.options.map(({ label }) => label),
		defaultId: index(step.initial),
		cancelId: index("cancel") === -1 ? index(step.initial) : index("cancel"),
		...(step.checkbox && { checkboxLabel: step.checkbox.label, checkboxChecked: step.checkbox.checked }),
	});
	const choice = step.options[response]?.id;
	if (!choice || choice === "cancel" || window.isDestroyed()) return;
	return { choice, checked: !!checkboxChecked };
}

export const cancelOption = () => ({ id: "cancel", label: mainT("runtime.cancelManagedProject") });

type Target = { cwd: string; model: string; endpoint: string };
interface ProjectScope {
	customize: boolean;
	checked: boolean;
	teamAllowed?: boolean;
	files?: { checked: boolean };
	edit?: boolean;
	command?: { checked: boolean };
	dynamic?: { source: "plugin" | "mcp"; provision: boolean };
}

export async function chooseProjectScope(
	window: BrowserWindow,
	ask: AdmissionAsk | undefined,
	target: Target,
	input: {
		conversation: boolean;
		localProject: boolean;
		canChooseTeam: boolean;
		canPreselect: boolean;
		resumeOnly: boolean;
		provision: boolean;
		nativeDetail: string;
	},
): Promise<ProjectScope | undefined> {
	const { conversation, localProject, canChooseTeam, canPreselect, resumeOnly } = input;
	const provision = { label: mainT("runtime.mcpProvision"), checked: false };
	const tools = [
		{ id: "files", label: mainT("runtime.workspaceTools"), next: true },
		{ id: "connected", label: mainT("runtime.connectedProjectTools"), next: true },
		...(canChooseTeam ? [{ id: "team", label: mainT("runtime.teamTextChoice"), next: true }] : []),
	];
	let initial = "text";
	let customSelected = false;
	let preselected = false;
	for (;;) {
		const selection: { choice: string; checked: boolean; advanced?: boolean } | undefined = ask
			? await ask({
					kind: conversation ? "conversation" : "project",
					title: mainT(conversation ? "runtime.conversationConfirm" : "admission.title"),
					target: conversation ? { model: target.model, endpoint: target.endpoint } : target,
					detail: mainT(conversation ? "admission.chatDetail" : "admission.detail"),
					options: [{ id: "text", label: mainT("admission.text") }, ...(localProject ? tools : [])],
					initial,
					checkbox: canPreselect
						? { label: mainT("admission.preselect"), checked: preselected, choices: ["text", "team"] }
						: undefined,
					advanced: localProject
						? { label: mainT("admission.custom"), detail: mainT("admission.defaults"), checked: customSelected }
						: undefined,
					labels: labels(),
				})
			: await projectChoice(window, undefined, {
					title: mainT("runtime.confirmManagedProject"),
					detail: input.nativeDetail,
					options: [
						{ id: "text", label: mainT("runtime.useManagedProject") },
						cancelOption(),
						...(localProject ? tools : []),
					],
					initial: "cancel",
					checkbox: input.provision
						? provision
						: canPreselect
							? { label: mainT("runtime.selectManagedMcp"), checked: false }
							: undefined,
				});
		if (!selection || window.isDestroyed()) return;
		initial = selection.choice;
		customSelected = selection.advanced === true;
		preselected = selection.checked;
		const customize = !ask || customSelected;
		const base = { customize, checked: selection.checked };
		if (initial === "text") return base;
		if (initial === "team" && canChooseTeam) {
			const team = await projectChoice(window, ask, {
				title: mainT("runtime.teamTextConfirm"),
				detail: mainT("runtime.teamTextScope", target),
				options: [
					{ id: "decline", label: mainT("runtime.teamTextDecline"), next: customize || selection.checked },
					{ id: "allow", label: mainT("runtime.teamTextAllow"), next: customize || selection.checked },
				],
				initial: "decline",
				back: true,
			});
			if (!team) return;
			if (team.choice === "back") continue;
			return { ...base, teamAllowed: team.choice === "allow" };
		}
		if (!localProject) return;
		if (initial === "connected") {
			const source = await projectChoice(window, ask, {
				title: mainT("runtime.connectedProjectTools"),
				detail: mainT("runtime.connectedToolsScope", target),
				options: [
					{ id: "plugin", label: mainT("runtime.connectedPlugins"), next: customize },
					cancelOption(),
					{ id: "mcp", label: mainT("runtime.connectedMcp"), next: customize },
				],
				initial: "cancel",
				checkbox: resumeOnly ? undefined : provision,
				back: true,
			});
			if (!source) return;
			if (source.choice === "back") continue;
			if (source.choice !== "plugin" && source.choice !== "mcp") return;
			return { ...base, dynamic: { source: source.choice, provision: !resumeOnly && source.checked } };
		}
		if (initial !== "files") return;
		let previousFiles: { choice: string; checked: boolean } | undefined;
		for (;;) {
			const files = await projectChoice(window, ask, {
				title: mainT("runtime.workspaceTools"),
				detail: mainT("runtime.workspaceScope", target),
				options: [
					{ id: "create", label: mainT("runtime.workspaceReadCreate"), next: customize },
					cancelOption(),
					{ id: "edit", label: mainT("runtime.workspaceEditable"), next: customize },
					{ id: "commands", label: mainT("runtime.workspaceCommands"), next: true },
				],
				initial: previousFiles?.choice ?? "cancel",
				checkbox: resumeOnly ? undefined : { ...provision, checked: previousFiles?.checked ?? false },
				back: true,
			});
			if (!files) return;
			if (files.choice === "back") break;
			if (files.choice !== "commands") return { ...base, files, edit: files.choice === "edit" };
			const command = await projectChoice(window, ask, {
				warning: true,
				title: mainT("runtime.workspaceCommands"),
				detail: mainT("runtime.workspaceCommandScope", target),
				checkbox: { label: mainT("runtime.workspaceBackgroundOptIn"), checked: false },
				options: [
					{
						id: "commands",
						label: mainT(ask ? "admission.commands" : "runtime.useManagedProject"),
						next: customize,
					},
					cancelOption(),
				],
				initial: "cancel",
				back: true,
			});
			if (!command) return;
			if (command.choice === "back") {
				previousFiles = files;
				continue;
			}
			return { ...base, files, edit: true, command };
		}
	}
}
