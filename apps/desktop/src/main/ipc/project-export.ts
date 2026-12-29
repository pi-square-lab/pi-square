import { ipcMain } from "electron";
import { mainT } from "../i18n/index.js";
import { handleExport, handleImport, ProjectExportError, readProjectMeta } from "../projects/project-archive.js";

// ─── Channels ───

export const PROJECT_EXPORT_CHANNELS = {
	EXPORT: "pi-square:project:export",
	IMPORT: "pi-square:project:import",
	READ_META: "pi-square:project:read-meta",
} as const;

// ─── Registration ───

interface IpcErrorPayload {
	error: { code: ProjectExportError["code"]; message: string };
}

function toErrorPayload(error: unknown): IpcErrorPayload {
	if (error instanceof ProjectExportError) {
		return { error: { code: error.code, message: error.message } };
	}
	const message = error instanceof Error ? error.message : String(error);
	return { error: { code: "extract-failed", message } };
}

export function registerProjectExportIpc(): () => void {
	ipcMain.handle(PROJECT_EXPORT_CHANNELS.READ_META, async (_event, projectDir: string) => {
		if (typeof projectDir !== "string" || !projectDir) return null;
		return readProjectMeta(projectDir);
	});

	ipcMain.handle(PROJECT_EXPORT_CHANNELS.EXPORT, async (_event, projectDir: string) => {
		if (typeof projectDir !== "string" || !projectDir) {
			return toErrorPayload(new ProjectExportError("invalid-zip", mainT("projectArchive.invalidPath")));
		}
		try {
			return await handleExport(projectDir);
		} catch (error) {
			return toErrorPayload(error);
		}
	});

	ipcMain.handle(PROJECT_EXPORT_CHANNELS.IMPORT, async () => {
		try {
			return await handleImport();
		} catch (error) {
			return toErrorPayload(error);
		}
	});

	return () => {
		ipcMain.removeHandler(PROJECT_EXPORT_CHANNELS.READ_META);
		ipcMain.removeHandler(PROJECT_EXPORT_CHANNELS.EXPORT);
		ipcMain.removeHandler(PROJECT_EXPORT_CHANNELS.IMPORT);
	};
}
