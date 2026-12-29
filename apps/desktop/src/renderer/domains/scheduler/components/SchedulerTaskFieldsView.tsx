import { ModelSelect } from "@shared/components/ModelSelect";
import { Switch } from "@pi-square-lab/ui/switch";
import { useTranslation } from "react-i18next";
import type { AutomationRunTargetMode } from "../../../../shared/automation";
import { NEW_SESSION_OPTION, type SchedulerTaskFieldsModel } from "../hooks/useSchedulerTaskFieldsModel";
import { AutomationPromptField } from "./AutomationPromptField";
import { FieldGroup, FieldRow, RowSelect } from "./AutomationFieldRows";
import { ScheduleEditorView } from "./schedule-picker/ScheduleEditorView";

export interface SchedulerTaskFieldsViewProps extends SchedulerTaskFieldsModel {
	readonly promptMinHeight: number;
	readonly showClaw: boolean;
}

const RUN_MODES: readonly AutomationRunTargetMode[] = ["new-session", "same-session"];

/** 自动化的编辑内容：标题、任务正文，其下按「详情 / 频率 / 通知」分组成设置行。 */
export function SchedulerTaskFieldsView({
	draft,
	namePlaceholder,
	promptBody,
	promptSkill,
	promptMinHeight,
	projectOptions,
	sessionOptions,
	sessionsLoading,
	scheduleKinds,
	scheduleSummary,
	showEnabled,
	showClaw,
	onChange,
	onPromptChange,
	onScheduleKindChange,
}: SchedulerTaskFieldsViewProps): JSX.Element {
	const { t } = useTranslation("automation");

	return (
		<div className="space-y-5">
			<input
				type="text"
				value={draft.name}
				onChange={(event) => onChange({ name: event.target.value })}
				aria-label={t("form.name")}
				className="w-full border-none bg-transparent text-[18px] font-semibold text-foreground placeholder:text-muted-foreground/40 focus:outline-none! focus-visible:outline-none! focus:shadow-none! focus-visible:shadow-none!"
				placeholder={namePlaceholder}
			/>

			<AutomationPromptField
				prompt={promptBody}
				skill={promptSkill}
				placeholder={t("form.promptPlaceholder")}
				cwd={draft.projectCwd}
				dialogMinHeight={Math.max(promptMinHeight, 240)}
				onChange={onPromptChange}
			/>

			<FieldGroup title={t("form.sectionDetails")}>
				<FieldRow label={t("form.runTarget")}>
					<RowSelect
						ariaLabel={t("form.runTarget")}
						options={RUN_MODES.map((mode) => ({ value: mode, label: t(`form.runMode.${mode}`) }))}
						value={draft.runMode}
						onChange={(runMode) => onChange({ runMode: runMode as AutomationRunTargetMode })}
					/>
				</FieldRow>
				<FieldRow label={t("form.project")}>
					<RowSelect
						ariaLabel={t("form.project")}
						options={projectOptions}
						value={draft.projectCwd}
						onChange={(projectCwd) => onChange({ projectCwd })}
					/>
				</FieldRow>
				{draft.runMode === "same-session" && (
					<FieldRow label={t("form.session")} hint={t("form.sessionHint")}>
						<RowSelect
							ariaLabel={t("form.session")}
							options={sessionOptions}
							value={draft.sessionPath ?? NEW_SESSION_OPTION}
							disabled={sessionsLoading}
							onChange={(sessionPath) =>
								onChange({ sessionPath: sessionPath === NEW_SESSION_OPTION ? null : sessionPath })
							}
						/>
					</FieldRow>
				)}
				<FieldRow label={t("form.model")}>
					<ModelSelect
						value={draft.model?.key ?? null}
						allowClear
						autoSelectDefault={false}
						placeholder={t("form.modelFollowDefault")}
						onChange={(key) =>
							onChange({
								model: key
									? {
											key,
											...(draft.model?.key === key && draft.model.reasoning
												? { reasoning: draft.model.reasoning }
												: {}),
										}
									: null,
							})
						}
						reasoning={
							draft.model
								? {
										value: draft.model.reasoning,
										onChange: (reasoning) =>
											draft.model && onChange({ model: { key: draft.model.key, reasoning } }),
									}
								: undefined
						}
						triggerClassName="h-8 bg-muted text-[12px] text-foreground hover:bg-accent"
					/>
				</FieldRow>
				{showEnabled && (
					<FieldRow label={t("form.enabledLabel")}>
						<Switch
							checked={draft.enabled}
							aria-label={t("form.enabledLabel")}
							onCheckedChange={(enabled) => onChange({ enabled })}
						/>
					</FieldRow>
				)}
			</FieldGroup>

			<FieldGroup title={t("form.sectionFrequency")}>
				<ScheduleEditorView
					kinds={scheduleKinds}
					schedule={draft.schedule}
					summary={scheduleSummary}
					onKindChange={onScheduleKindChange}
					onChange={(schedule) => onChange({ schedule })}
				/>
			</FieldGroup>

			{(draft.notifyEnabled || draft.notifyClaw) && (
				<FieldGroup title={t("form.sectionNotify")}>
					<p className="px-4 py-2.5 text-[12px] text-muted-foreground">
						{draft.notifyClaw && !showClaw ? t("form.notifyClawApproval") : t("form.notifyUnsupported")}
					</p>
					{draft.notifyEnabled && (
						<FieldRow label={t("form.notify")}>
							<Switch checked aria-label={t("form.notify")} onCheckedChange={() => onChange({ notifyEnabled: false })} />
						</FieldRow>
					)}
					{draft.notifyClaw && showClaw && (
						<FieldRow label={t("form.notifyClaw")}>
							<Switch checked aria-label={t("form.notifyClaw")} onCheckedChange={() => onChange({ notifyClaw: false })} />
						</FieldRow>
					)}
				</FieldGroup>
			)}
		</div>
	);
}
