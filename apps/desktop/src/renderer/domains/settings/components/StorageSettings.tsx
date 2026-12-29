import { StorageSettingsView } from "@pi-square-lab/theme-ui/settings";
import { useStorageSettingsModel } from "./useStorageSettingsModel";

export function StorageSettings(): JSX.Element {
	return <StorageSettingsView {...useStorageSettingsModel()} />;
}
