import { SendButton as ThemeSendButton } from "@pi-square-lab/theme-ui/chat/SendButton";
import type { SendButtonProps as ThemeSendButtonProps } from "@pi-square-lab/theme-ui/chat";
import { useTranslation } from "react-i18next";

export type { SendButtonLabels } from "@pi-square-lab/theme-ui/chat";

type HostSendButtonProps = Omit<ThemeSendButtonProps, "labels">;

/** Desktop adapter: injects i18n labels into props-driven SendButton. */
export function SendButton(props: HostSendButtonProps): JSX.Element {
	const { t } = useTranslation("chat");
	const stopLabels = {
		running: t("sendButton.stopAtCheckpoint"),
		waiting: t("sendButton.forceStop"),
		forcing: t("sendButton.forcing"),
	};
	return (
		<ThemeSendButton
			{...props}
			labels={{
				sendMessage: t("sendButton.sendMessage"),
				stopGenerating: props.stopState ? stopLabels[props.stopState] : t("sendButton.stopGenerating"),
			}}
		/>
	);
}
