import { MagpieHandoverDialogView } from "@pi-square-lab/theme-ui/overlays";
import { ProviderIcon } from "@pi-square-lab/theme-ui/shared";
import { useMagpieHandoverDialogModel } from "./useMagpieHandoverDialogModel";

const PI_SQUARE_ICON_SRC = "./icon.png";

/** 用户从模型设置页主动打开的 Magpie 接入指南。 */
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
