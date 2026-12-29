import type { MagpieHandoverDialogViewLabels } from "@pi-square-lab/theme-ui/overlays";
import { magpieHandoverDialogAtom } from "@shared/store/magpie-handover-atoms";
import { useAtom } from "jotai";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

/** 官方插件的包名:用户在 Magpie 插件页按它搜索。 */
export const MAGPIE_PLUGIN_NAME = "magpie-pi-square";
const MAGPIE_PLUGIN_GUIDE_URL = "https://github.com/pi-square-lab/magpie-pi-square#readme";
const COPIED_RESET_MS = 1600;

export interface MagpieHandoverDialogModel {
	readonly visible: boolean;
	readonly copied: boolean;
	readonly labels: MagpieHandoverDialogViewLabels;
	readonly onCopyPluginName: () => void;
	readonly onOpenGuide: () => void;
	readonly onClose: () => void;
}

export function useMagpieHandoverDialogModel(): MagpieHandoverDialogModel {
	const { t } = useTranslation("common");
	const [state, setState] = useAtom(magpieHandoverDialogAtom);
	const [copied, setCopied] = useState(false);
	const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

	useEffect(() => {
		return () => {
			if (copiedTimer.current) clearTimeout(copiedTimer.current);
		};
	}, []);

	const onCopyPluginName = useCallback(() => {
		void navigator.clipboard
			.writeText(MAGPIE_PLUGIN_NAME)
			.then(() => {
				setCopied(true);
				if (copiedTimer.current) clearTimeout(copiedTimer.current);
				copiedTimer.current = setTimeout(() => setCopied(false), COPIED_RESET_MS);
			})
			.catch(() => {});
	}, []);

	const onOpenGuide = useCallback(() => {
		void window.piSquare.shell.openExternal(MAGPIE_PLUGIN_GUIDE_URL);
	}, []);

	const onClose = useCallback(() => setState(null), [setState]);

	return {
		visible: state !== null,
		copied,
		labels: {
			eyebrow: t("magpieHandover.guideEyebrow"),
			title: t("magpieHandover.guideTitle"),
			description: t("magpieHandover.guideDescription"),
			stepInstall: t("magpieHandover.stepInstall"),
			stepConnect: t("magpieHandover.stepConnect"),
			stepUse: t("magpieHandover.stepUse"),
			pluginName: MAGPIE_PLUGIN_NAME,
			pluginPublisher: t("magpieHandover.pluginPublisher"),
			copy: t("magpieHandover.copy"),
			copied: t("magpieHandover.copied"),
			primary: t("magpieHandover.primary"),
			guide: t("magpieHandover.guide"),
			close: t("magpieHandover.close"),
		},
		onCopyPluginName,
		onOpenGuide,
		onClose,
	};
}
