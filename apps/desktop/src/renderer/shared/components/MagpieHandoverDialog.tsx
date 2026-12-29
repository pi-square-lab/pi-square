import { MagpieHandoverDialogView } from "@pi-square-lab/theme-ui/overlays";
import { ProviderIcon } from "@pi-square-lab/theme-ui/shared";
import { useMagpieHandoverDialogModel } from "./useMagpieHandoverDialogModel";

const PI_SQUARE_ICON_SRC = "./icon.png";

/** 升级后告诉老用户:Magpie 改由 Magpie 在其 Agents 页接入 pi-square。 */
export function MagpieHandoverDialog(): JSX.Element {
	const model = useMagpieHandoverDialogModel();
	return (
		<MagpieHandoverDialogView
			{...model}
			piSquareIcon={<img src={PI_SQUARE_ICON_SRC} alt="pi-square" draggable={false} className="size-full object-cover select-none" />}
			magpieIcon={<ProviderIcon symbol="magpie" className="size-10" />}
		/>
	);
}
