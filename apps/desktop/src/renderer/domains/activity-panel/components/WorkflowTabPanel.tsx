import { TranscriptConversation } from "@domains/conversation/components/TranscriptConversation";
import { Button } from "@shared/components/ui/button";
import { subagentName } from "@shared/lib/subagent-presentation";
import { isSubagentActive } from "@shared/store/atoms";
import { useNavigate } from "@tanstack/react-router";
import { WorkflowTabPanelView } from "@pi-square-lab/theme-ui/activity/WorkflowTabPanelView";
import { TodoTimeline } from "@pi-square-lab/theme-ui/chat";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useTodoLabels } from "../hooks/useTodoTabPanelModel";
import { useWorkflowTabPanelModel } from "../hooks/useWorkflowTabPanelModel";
import { useActivityWorkspace } from "../registry/context";

// 组件按父会话和任务标识重建；切换、隐藏或撤掉原支时，迟到的回执不会进入新面板。
function ManualReview({ read }: { read: () => Promise<string | undefined> }) {
	const { t } = useTranslation("chat");
	const [state, setState] = useState<"idle" | "loading" | "failed" | { text: string }>("idle");
	async function load() {
		setState("loading");
		try {
			const text = await read();
			setState(text ? { text } : "failed");
		} catch {
			setState("failed");
		}
	}
	if (typeof state === "object") return <div className="min-h-0 flex-1 select-text overflow-auto whitespace-pre-wrap break-words p-3 text-[13px] leading-relaxed">{state.text}</div>;
	return (
		<div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 text-[12px] text-muted-foreground">
			{state === "failed" && <span role="alert">{t("subagentCard.resultUnavailable")}</span>}
			<Button variant="outline" size="sm" disabled={state === "loading"} onClick={load}>
				{state === "failed" ? t("subagentCard.retry") : state === "loading" ? t("subagentCard.readingResult") : t("subagentCard.readResult")}
			</Button>
		</div>
	);
}

export function WorkflowTabPanel(): JSX.Element {
	const { t } = useTranslation("chat");
	const navigate = useNavigate();
	const todoLabels = useTodoLabels();
	const { selected, transcript, review, ...model } = useWorkflowTabPanelModel();
	const workspace = useActivityWorkspace();
	const file = selected?.sessionFile;
	const waiting = transcript.loading || (!file && selected && isSubagentActive(selected.status));
	return (
		<WorkflowTabPanelView
			items={model.items}
			emptyLabel={t("activityPanel.workflow.empty")}
			stopLabel={t("activityPanel.workflow.stop")}
			noTranscriptLabel={
				waiting
					? t("subagentCard.waitingForSession")
					: selected?.finalText || t("activityPanel.workflow.noTranscript")
			}
			hasTranscript={!!review || transcript.messages.length > 0}
			messageList={review ? <ManualReview key={review.key} read={review.read} /> :
				<TranscriptConversation
					key={file}
					feedKey={file ?? null}
					messages={transcript.messages}
					workspace={workspace}
					isStreaming={selected?.status === "running"}
				/>
			}
			onSelect={model.onSelect}
			onStop={model.onStop}
		>
			{transcript.todoItems?.length ? (
				<details key={file} open className="group/todos min-w-0 basis-full border-b border-border/50 pb-1">
					<summary className="flex cursor-pointer list-none items-center gap-1 py-1 text-[12px] font-medium text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
						<span
							aria-hidden="true"
							className="icon-[solar--alt-arrow-down-linear] size-3.5 shrink-0 -rotate-90 group-open/todos:rotate-0"
						/>
						{t("activityPanel.tabs.todo")}
					</summary>
					<TodoTimeline
						items={transcript.todoItems}
						labels={todoLabels}
						className="max-h-[min(18vh,9rem)] overflow-y-auto [overflow-wrap:anywhere]"
					/>
				</details>
			) : null}
			{model.stopFailed && (
				<span role="alert" className="text-[12px] text-destructive">
					{t("subagentCard.stopFailed")}
				</span>
			)}
			{transcript.failed && (
				<>
					<span role="alert" className="text-[12px] text-destructive">
						{t("subagentCard.loadFailed")}
					</span>
					<Button variant="ghost" size="sm" onClick={transcript.retry}>
						{t("subagentCard.retry")}
					</Button>
				</>
			)}
			{file && selected && !transcript.loading && !transcript.failed && (
				<Button
					variant="ghost"
					size="sm"
					className="ml-auto min-w-0 text-[12px]"
					onClick={() =>
						void navigate({
							to: "/viewer/$path",
							params: { path: encodeURIComponent(file) },
							search: { origin: "subagent" },
						})
					}
				>
					<span className="truncate">{t("subagentCard.open", { name: subagentName(selected) })}</span>
					<span aria-hidden="true" className="icon-[solar--arrow-right-up-linear] h-3.5 w-3.5" />
				</Button>
			)}
		</WorkflowTabPanelView>
	);
}
