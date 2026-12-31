import { useProjectActions } from "@domains/project/hooks/useProjects";
import { Button } from "@shared/components/ui/button";
import { waitForCommittedPaint } from "@shared/lib/committed-paint";
import { openSettingsModal } from "@shared/store/atoms";
import { showToast } from "@shared/store/toast-atoms";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { SessionAdmissionRequest } from "../../../../../shared/session-admission";
import { sessionOpenErrorMessage, sessionOpenFailureToast } from "../../hooks/session-open-failure";
import { captureSendModel } from "../../services/conversation-model-selection";

/** 只在用户主动点击时申请当前目录的历史；不建会话，也不触碰输入草稿。 */
export function NewSessionHistoryButton({ request }: { readonly request: SessionAdmissionRequest }): JSX.Element {
	const { t } = useTranslation(["chat", "project"]);
	const { reloadAuthorizedSessions } = useProjectActions();
	const [loading, setLoading] = useState(false);
	const [awaitingAdmission, setAwaitingAdmission] = useState(false);
	const pending = useRef<AbortController | null>(null);
	useEffect(() => () => pending.current?.abort(), []);

	async function loadHistory() {
		if (pending.current) return;
		// 无默认模型时也能按点击时的选择授权目录；带路径的历史始终按原绑定恢复。
		const { cwd, scenario, sessionPath } = request;
		const modelKey = sessionPath === undefined ? captureSendModel(false).selectedModel : undefined;
		const controller = new AbortController();
		pending.current = controller;
		const { signal } = controller;
		setLoading(true);
		try {
			await waitForCommittedPaint({ signal });
			if (signal.aborted) return;
			const result = await window.piSquare.session.prepare({
				cwd,
				scenario,
				...(sessionPath !== undefined && { sessionPath }),
				...(modelKey && { modelKey }),
			}, (visible) => {
				if (!signal.aborted) setAwaitingAdmission(visible);
			});
			if (signal.aborted || result.status === "cancelled") return;
			if (result.status === "blocked") {
				showToast(
					sessionOpenFailureToast({
						message: result.reason,
						admissionReason: result.reason,
						t: (key, params) => t(key, params),
						openModelSettings: () => openSettingsModal({ tab: "models" }),
					}),
				);
				return;
			}
			const count = await reloadAuthorizedSessions(request.cwd, signal);
			if (!signal.aborted && count === 0) showToast({ message: t("project:sidebar.projects.noSessions") });
		} catch (error) {
			if (!signal.aborted) showToast({ variant: "error", message: sessionOpenErrorMessage(error) });
		} finally {
			pending.current = null;
			if (!signal.aborted) {
				setAwaitingAdmission(false);
				setLoading(false);
			}
		}
	}

	return (
		<Button
			type="button"
			variant="ghost"
			size="xs"
			className="ml-auto text-muted-foreground"
			disabled={loading}
			aria-busy={loading}
			onClick={() => void loadHistory()}
		>
			<span
				aria-hidden="true"
				className={loading
					? "icon-[solar--refresh-linear] h-3.5 w-3.5 animate-spin"
					: "icon-[solar--history-linear] h-3.5 w-3.5"}
			/>
			{awaitingAdmission ? t("chat:executionModeSelector.waitingForHistory") : t("chat:sessionOpenFailed.loadHistory")}
		</Button>
	);
}
