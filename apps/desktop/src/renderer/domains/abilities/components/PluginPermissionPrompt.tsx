import type { AbilitiesModel } from "../types";
import { PluginInstallSetupDialog } from "./PluginInstallSetupDialog";

/** 只使用安装后读取的宿主快照，不能按同名 slug 回退到随包或其他来源。 */
export function PluginPermissionPrompt({ model }: { model: AbilitiesModel }): JSX.Element | null {
	const item = model.pendingPluginSetup;
	if (!item) return null;
	return (
		<PluginInstallSetupDialog
			key={`${item.id}:${item.version}`}
			item={item}
			model={model}
			onClose={model.dismissPermissionPrompt}
		/>
	);
}
