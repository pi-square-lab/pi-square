import type { IpcRenderer, IpcRendererEvent, WebUtils } from "electron";
import { PERSIST_IMAGE_FILES_CHANNEL, PERSIST_PASTED_TEXT_CHANNEL } from "../../shared/image-cache.js";
import { PROJECTS_CHANNELS } from "../../shared/projects-ipc.js";
import type { DesktopApi } from "../api.js";
import type { DesktopThemeChangeRequest } from "../api-types/theme.js";
import { FS_READ_TEXT_PREVIEW_CHANNEL } from "../fs-types.js";
import { onIpcEvent, onIpcVoidEvent } from "./helper.js";

export function createSystemApi(
	ipc: IpcRenderer,
	webUtils: WebUtils,
): Pick<
	DesktopApi,
	| "dialog"
	| "theme"
	| "fs"
	| "skills"
	| "config"
	| "knowledge"
	| "models"
	| "mcp"
	| "media"
	| "runtimes"
	| "settings"
	| "shell"
	| "clipboard"
	| "window"
	| "updater"
	| "tray"
	| "debug"
	| "diagnostics"
	| "permissions"
> {
	return {
		dialog: {
			selectFolder: () => ipc.invoke("pi-square:dialog:select-folder"),
			selectFolders: () => ipc.invoke("pi-square:dialog:select-folders"),
			selectImages: () => ipc.invoke("pi-square:dialog:select-images"),
			selectFiles: (defaultPath) => ipc.invoke("pi-square:dialog:select-files", defaultPath),
			openFileContents: (options) => ipc.invoke("pi-square:dialog:open-file-contents", options),
			saveHtml: (defaultFileName, content) => ipc.invoke("pi-square:dialog:save-html", defaultFileName, content),
			saveData: (defaultFileName, content, encoding, options) =>
				ipc.invoke("pi-square:dialog:save-data", defaultFileName, content, encoding, options),
			saveCopy: (sourcePath, options) => ipc.invoke("pi-square:dialog:save-copy", sourcePath, options),
			persistImages: (sessionId, images) => ipc.invoke("pi-square:dialog:persist-images", sessionId, images),
			persistImageFiles: async (sessionId, files) => {
				const images = await Promise.all(
					files.map(async (file) => {
						const path = webUtils.getPathForFile(file);
						return {
							id: crypto.randomUUID(),
							mimeType: file.type || "image/png",
							source: path
								? ({ kind: "file-path", path } as const)
								: ({ kind: "bytes", data: await file.arrayBuffer() } as const),
						};
					}),
				);
				return ipc.invoke(PERSIST_IMAGE_FILES_CHANNEL, sessionId, images);
			},
			persistPastedText: (sessionId, id, text) => ipc.invoke(PERSIST_PASTED_TEXT_CHANNEL, sessionId, id, text),
		},
		theme: {
			set: (mode) => ipc.invoke("pi-square:theme:set", mode),
			getNative: () => ipc.invoke("pi-square:theme:get-native"),
			onNativeChanged: (handler) => onIpcEvent(ipc, "pi-square:theme:native-changed", handler),
			onModeRequested: (handler) => onIpcEvent(ipc, "pi-square:theme:mode-requested", handler),
			onChangeRequested: (handler) => {
				const listener = (_event: IpcRendererEvent, data: unknown) => {
					const request = data as {
						requestId?: unknown;
						mode?: unknown;
						themeId?: unknown;
					};
					if (typeof request.requestId !== "string") return;
					const changeRequest: DesktopThemeChangeRequest = {};
					if (request.mode === "light" || request.mode === "dark" || request.mode === "auto") {
						changeRequest.mode = request.mode;
					}
					if (typeof request.themeId === "string") {
						changeRequest.themeId = request.themeId;
					}
					void Promise.resolve(handler(changeRequest)).then(
						(state) => ipc.send("pi-square:theme:change-response", { requestId: request.requestId, state }),
						(error: unknown) =>
							ipc.send("pi-square:theme:change-response", {
								requestId: request.requestId,
								error: error instanceof Error ? error.message : String(error),
							}),
					);
				};
				ipc.on("pi-square:theme:change-requested", listener);
				return () => ipc.removeListener("pi-square:theme:change-requested", listener);
			},
			onStateRequested: (handler) => {
				const listener = (_event: IpcRendererEvent, data: unknown) => {
					const request = data as { requestId?: unknown };
					if (typeof request.requestId !== "string") return;
					void Promise.resolve(handler()).then(
						(state) => ipc.send("pi-square:theme:state-response", { requestId: request.requestId, state }),
						(error: unknown) =>
							ipc.send("pi-square:theme:state-response", {
								requestId: request.requestId,
								error: error instanceof Error ? error.message : String(error),
							}),
					);
				};
				ipc.on("pi-square:theme:state-requested", listener);
				return () => ipc.removeListener("pi-square:theme:state-requested", listener);
			},
			onHelpRequested: (handler) => {
				const listener = (_event: IpcRendererEvent, data: unknown) => {
					const request = data as { requestId?: unknown };
					if (typeof request.requestId !== "string") return;
					void Promise.resolve(handler()).then(
						(help) => ipc.send("pi-square:theme:help-response", { requestId: request.requestId, help }),
						(error: unknown) =>
							ipc.send("pi-square:theme:help-response", {
								requestId: request.requestId,
								error: error instanceof Error ? error.message : String(error),
							}),
					);
				};
				ipc.on("pi-square:theme:help-requested", listener);
				return () => ipc.removeListener("pi-square:theme:help-requested", listener);
			},
		},
		fs: {
			readDir: (dirPath) => ipc.invoke("pi-square:fs:read-dir", dirPath),
			readFile: (filePath) => ipc.invoke("pi-square:fs:read-file", filePath),
			readTextPreviewFile: (filePath) => ipc.invoke(FS_READ_TEXT_PREVIEW_CHANNEL, filePath),
			readEditableTextFile: (filePath) => ipc.invoke("pi-square:fs:read-editable-text", filePath),
			saveEditableTextFile: (filePath, content, options) =>
				ipc.invoke("pi-square:fs:save-editable-text", filePath, content, options),
			writeFile: (filePath, content, encoding) =>
				ipc.invoke("pi-square:fs:write-file", filePath, content, encoding ?? "utf8"),
			stat: (filePath) => ipc.invoke("pi-square:fs:stat", filePath),
			rename: (oldPath, newPath) => ipc.invoke("pi-square:fs:rename", oldPath, newPath),
			delete: (targetPath) => ipc.invoke("pi-square:fs:delete", targetPath),
			move: (sourcePath, destDir) => ipc.invoke("pi-square:fs:move", sourcePath, destDir),
			prepareDrop: (files, destinationDirectory) => {
				const sourcePaths = files.map((file) => webUtils.getPathForFile(file)).filter(Boolean);
				return ipc.invoke("pi-square:file-transfer:prepare-drop", sourcePaths, destinationDirectory);
			},
			prepareTransfer: (sourcePaths, destinationDirectory) =>
				ipc.invoke("pi-square:file-transfer:prepare-drop", [...sourcePaths], destinationDirectory),
			commitDrop: (planId, action, conflictPolicy) =>
				ipc.invoke("pi-square:file-transfer:commit-drop", planId, action, conflictPolicy),
			cancelDrop: (planId) => ipc.invoke("pi-square:file-transfer:cancel-drop", planId),
			startDrag: (paths) => ipc.send("pi-square:file-transfer:start-drag", [...paths]),
			cacheDragIcon: (path, pngDataUrl) => ipc.send("pi-square:file-transfer:cache-drag-icon", path, pngDataUrl),
			createEntry: (parentDirectory, name, kind) =>
				ipc.invoke("pi-square:fs:create-entry", parentDirectory, name, kind),
			createDirectory: (dirPath) => ipc.invoke("pi-square:fs:create-directory", dirPath),
			listSubDirs: (dirPath) => ipc.invoke("pi-square:fs:list-sub-dirs", dirPath),
			listFilesRecursive: (rootPath, options) =>
				ipc.invoke(
					"pi-square:fs:list-files-recursive",
					rootPath,
					options?.includeDirectories ? { includeDirectories: true } : undefined,
				),
			watchDir: (dirPath) => ipc.invoke("pi-square:fs:watch-dir", dirPath),
			unwatchDir: (dirPath) => ipc.invoke("pi-square:fs:unwatch-dir", dirPath),
			onDirChanged: (handler) => onIpcEvent(ipc, "pi-square:fs:dir-changed", handler),
			pathForFile: (file) => webUtils.getPathForFile(file),
		},
		skills: {
			list: (cwd) => ipc.invoke("pi-square:skills:list", cwd),
			listManageable: (cwd) => ipc.invoke("pi-square:skills:list-manageable", cwd),
			setGlobalEnabled: (skillKey, enabled) => ipc.invoke("pi-square:skills:set-global-enabled", skillKey, enabled),
			setProjectOverride: (cwd, skillKey, enabled) =>
				ipc.invoke("pi-square:skills:set-project-override", cwd, skillKey, enabled),
			clearProjectOverride: (cwd, skillKey) => ipc.invoke("pi-square:skills:clear-project-override", cwd, skillKey),
			installFromMarketSlug: (type, slug) => ipc.invoke("pi-square:skills:install-from-market-slug", type, slug),
			importCustom: (archiveBuffer) => ipc.invoke("pi-square:skills:import-custom", archiveBuffer),
			uninstall: (name, type) => ipc.invoke("pi-square:skills:uninstall", name, type),
			toggle: (name) => ipc.invoke("pi-square:skills:toggle", name),
			getMarketManifest: () => ipc.invoke("pi-square:skills:get-market-manifest"),
			getSkillMdPath: (name, type, cwd) => ipc.invoke("pi-square:skills:get-skill-md-path", name, type, cwd),
		},
		config: {
			get: () => ipc.invoke("pi-square:config:get"),
			set: (config) => ipc.invoke("pi-square:config:set", config),
			onShortcutsChanged: (handler) => onIpcEvent(ipc, "pi-square:shortcuts:changed", handler),
			onProjectsChanged: (handler) => onIpcVoidEvent(ipc, PROJECTS_CHANNELS.CHANGED, handler),
		},
		knowledge: {
			scanNow: () => ipc.invoke("pi-square:kb:scan-now"),
			retryFailed: () => ipc.invoke("pi-square:kb:retry-failed"),
			reload: () => ipc.invoke("pi-square:kb:reload"),
			list: () => ipc.invoke("pi-square:kb:list"),
			listDir: (kbId, relPath) => ipc.invoke("pi-square:kb:list-dir", kbId, relPath),
			fileStatuses: () => ipc.invoke("pi-square:kb:statuses"),
			addFiles: (kbId, sourcePaths, move) => ipc.invoke("pi-square:kb:add-files", kbId, sourcePaths, move),
			deleteEntry: (kbId, relPath) => ipc.invoke("pi-square:kb:delete-entry", kbId, relPath),
			renameEntry: (kbId, relPath, newName) => ipc.invoke("pi-square:kb:rename-entry", kbId, relPath, newName),
			create: (name) => ipc.invoke("pi-square:kb:create", name),
			delete: (name) => ipc.invoke("pi-square:kb:delete", name),
			rename: (oldName, newName) => ipc.invoke("pi-square:kb:rename", oldName, newName),
			clearWiki: () => ipc.invoke("pi-square:kb:clear-wiki"),
			clearRecords: () => ipc.invoke("pi-square:kb:clear-records"),
			deleteWiki: (kbId, relPaths) => ipc.invoke("pi-square:kb:delete-wiki", kbId, relPaths),
			isProcessing: () => ipc.invoke("pi-square:kb:is-processing"),
			onProcessingChanged: (handler) => onIpcEvent(ipc, "pi-square:kb:processing-changed", handler),
			onStatusesChanged: (handler) => onIpcEvent(ipc, "pi-square:kb:statuses-changed", handler),
		},
		models: {
			get: () => ipc.invoke("pi-square:models:get"),
			set: (config) => ipc.invoke("pi-square:models:set", config),
			getDiagnostics: () => ipc.invoke("pi-square:models:get-diagnostics"),
			copyApiKey: (providerId) => ipc.invoke("pi-square:models:copy-api-key", providerId),
			listPresets: () => ipc.invoke("pi-square:models:list-presets"),
			takeMagpieHandoverNotice: () => ipc.invoke("pi-square:models:take-magpie-handover-notice"),
			refreshPresetModels: (providerId, apiKey, baseUrl) =>
				ipc.invoke("pi-square:models:refresh-preset-models", providerId, apiKey, baseUrl),
			refreshPresetCatalog: () => ipc.invoke("pi-square:models:refresh-preset-catalog"),
			onPresetsUpdated: (handler) => onIpcVoidEvent(ipc, "pi-square:models:presets-updated", handler),
			probe: (ref) => ipc.invoke("pi-square:models:probe", ref),
			fetchProviderModels: (providerName) => ipc.invoke("pi-square:models:fetch-provider-models", providerName),
			lookupModelMetadata: (modelId) => ipc.invoke("pi-square:models:lookup-model-metadata", modelId),
			onChanged: (handler) => onIpcEvent(ipc, "pi-square:models:changed", handler),
		},
		mcp: {
			listTools: (serverName, cwd) => ipc.invoke("pi-square:mcp:list-tools", serverName, cwd),
			listReferenceable: (cwd) => ipc.invoke("pi-square:mcp:list-referenceable", cwd),
			get: () => ipc.invoke("pi-square:mcp:get"),
			set: (config) => ipc.invoke("pi-square:mcp:set", config),
			getProject: (cwd) => ipc.invoke("pi-square:mcp:get-project", cwd),
			setProject: (cwd, config) => ipc.invoke("pi-square:mcp:set-project", cwd, config),
			login: (serverName, options) => ipc.invoke("pi-square:mcp:login", serverName, options),
			logout: (serverName) => ipc.invoke("pi-square:mcp:logout", serverName),
			hasAuth: (serverName) => ipc.invoke("pi-square:mcp:has-auth", serverName),
			authStatus: (serverNames) => ipc.invoke("pi-square:mcp:auth-status", serverNames),
			getSetupLoginStatus: (serverName) => ipc.invoke("pi-square:mcp:get-setup-login-status", serverName),
			startSetupLogin: (serverName, requestId) =>
				ipc.invoke("pi-square:mcp:start-setup-login", serverName, requestId),
			cancelSetupLogin: (requestId) => ipc.invoke("pi-square:mcp:cancel-setup-login", requestId),
			clearSetupLogin: (serverName) => ipc.invoke("pi-square:mcp:clear-setup-login", serverName),
		},
		media: {
			listProviders: () => ipc.invoke("pi-square:media:list-providers"),
			getAudioMetadata: (filePath) => ipc.invoke("pi-square:media:audio-metadata", filePath),
		},
		runtimes: {
			getStatus: () => ipc.invoke("pi-square:runtimes:get-status"),
			reinstall: (type) => ipc.invoke("pi-square:runtimes:reinstall", type),
			uninstall: (type) => ipc.invoke("pi-square:runtimes:uninstall", type),
			cancelInstall: (type) => ipc.invoke("pi-square:runtimes:cancel-install", type),
			redetect: () => ipc.invoke("pi-square:runtimes:redetect"),
			installGit: () => ipc.invoke("pi-square:runtimes:install-git"),
			listShellCandidates: () => ipc.invoke("pi-square:runtimes:list-shell-candidates"),
			getShellPath: () => ipc.invoke("pi-square:runtimes:get-shell-path"),
			setShellPath: (path) => ipc.invoke("pi-square:runtimes:set-shell-path", path),
		},
		settings: {
			getChromiumHttp3: () => ipc.invoke("pi-square:settings:get-chromium-http3"),
			setChromiumHttp3: (enabled) => ipc.invoke("pi-square:settings:set-chromium-http3", enabled),
		},
		shell: {
			showInFolder: (fullPath) => ipc.invoke("pi-square:shell:show-in-folder", fullPath),
			showItemInFolder: (fullPath) => ipc.invoke("pi-square:shell:show-item-in-folder", fullPath),
			openExternal: (url) => ipc.invoke("pi-square:shell:open-external", url),
		},
		clipboard: {
			writeImage: (dataUrl) => ipc.invoke("pi-square:clipboard:write-image", dataUrl),
			writeUserMessage: (request) => ipc.invoke("pi-square:clipboard:write-user-message", request),
			pasteUserMessage: (sessionId) => ipc.invoke("pi-square:clipboard:paste-user-message", sessionId),
		},
		window: {
			minimize: () => ipc.invoke("pi-square:window:minimize"),
			maximize: () => ipc.invoke("pi-square:window:maximize"),
			close: () => ipc.invoke("pi-square:window:close"),
			isMaximized: () => ipc.invoke("pi-square:window:is-maximized"),
			onMaximizedChanged: (handler) => onIpcEvent(ipc, "pi-square:window:maximized-changed", handler),
			toggleAlwaysOnTop: () => ipc.invoke("pi-square:window:toggle-always-on-top"),
			isAlwaysOnTop: () => ipc.invoke("pi-square:window:is-always-on-top"),
			captureRegion: (rect, defaultFileName) => ipc.invoke("pi-square:window:capture-region", rect, defaultFileName),
		},
		updater: {
			check: () => ipc.invoke("pi-square:updater:check"),
			sync: () => ipc.invoke("pi-square:updater:sync"),
			getState: () => ipc.invoke("pi-square:updater:get-state"),
			getCurrentVersion: () => ipc.invoke("pi-square:updater:get-current-version"),
			getCurrentReleaseNote: () => ipc.invoke("pi-square:updater:get-current-release-note"),
			download: () => ipc.invoke("pi-square:updater:download"),
			install: () => ipc.invoke("pi-square:updater:install"),
			dismiss: () => ipc.invoke("pi-square:updater:dismiss"),
			cancel: () => ipc.invoke("pi-square:updater:cancel"),
			onStateChanged: (handler) => onIpcEvent(ipc, "pi-square:updater:state", handler),
		},
		tray: {
			setQuitBehavior: (hideToTray) => ipc.invoke("pi-square:tray:set-quit-behavior", hideToTray),
			getQuitBehavior: () => ipc.invoke("pi-square:tray:get-quit-behavior"),
			setTooltip: (text) => ipc.invoke("pi-square:tray:set-tooltip", text),
		},
		debug: {
			parseToolCalls: (sessionPath) => ipc.invoke("pi-square:debug:parse-tool-calls", sessionPath),
			listRequestFiles: (projectName, sessionId) =>
				ipc.invoke("pi-square:debug:list-request-files", projectName, sessionId),
			clearDebugDir: () => ipc.invoke("pi-square:debug:clear-debug-dir"),
		},
		diagnostics: {
			exportDiagnosticsPackage: (options) => ipc.invoke("pi-square:diagnostics:export", options),
			getLogDir: () => ipc.invoke("pi-square:diagnostics:get-log-dir"),
		},
		permissions: {
			checkAll: () => ipc.invoke("pi-square:permissions:check-all"),
			openPane: (kind) => ipc.invoke("pi-square:permissions:open-pane", kind),
		},
	};
}
