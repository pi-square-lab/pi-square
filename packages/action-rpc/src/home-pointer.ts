import { homedir } from "node:os";
import { join, relative } from "node:path";
import {
	isRecord,
	PI_SQUARE_CONFIG_DIR_ENV,
	PI_SQUARE_HOME_ENV,
	PRODUCT,
	type RootKind,
	readStorageJson,
	storagePath,
	storageRoot,
	writeStorageJson,
} from "./storage-ownership.js";

export const BOOTSTRAP_DIR_NAME = PRODUCT;
export const BOOTSTRAP_POINTER_FILE_NAME = "home-pointer.json";
export const BOOTSTRAP_POINTER_SCHEMA_VERSION = 2;
export const PI_SQUARE_BOOTSTRAP_CONFIG_DIR_ENV = "PI_SQUARE_BOOTSTRAP_CONFIG_DIR";

export interface PiSquareBootstrapPointer {
	readonly schemaVersion: typeof BOOTSTRAP_POINTER_SCHEMA_VERSION;
	readonly piSquareHome?: string;
	readonly updateDirsFollowHome?: boolean;
	readonly updateCacheDir?: string;
	readonly updateStoreRoot?: string;
	readonly updatedAt: string;
}

export interface BootstrapResolveOptions {
	readonly env?: NodeJS.ProcessEnv;
	readonly platform?: NodeJS.Platform;
	readonly homeDir?: string;
}

/** 与 Go os.UserConfigDir() 对齐。 */
export function getUserConfigBaseDir(options: BootstrapResolveOptions = {}): string {
	const env = options.env ?? process.env;
	const platform = options.platform ?? process.platform;
	const home = options.homeDir ?? homedir();
	if (platform === "win32") return env.APPDATA?.trim() || join(home, "AppData", "Roaming");
	if (platform === "darwin") return join(home, "Library", "Application Support");
	return env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
}

export function getBootstrapDirectory(options: BootstrapResolveOptions = {}): string {
	const explicit = (options.env ?? process.env)[PI_SQUARE_BOOTSTRAP_CONFIG_DIR_ENV]?.trim();
	return storagePath(
		explicit || join(getUserConfigBaseDir(options), BOOTSTRAP_DIR_NAME),
		options.homeDir ?? homedir(),
	);
}

export function getBootstrapPointerFilePath(options: BootstrapResolveOptions = {}): string {
	return join(getBootstrapDirectory(options), BOOTSTRAP_POINTER_FILE_NAME);
}

function nonEmpty(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0 && value.trim() === value;
}

// 纯解析不代表已授权；只有 read* 才验证引导目录身份和每个目标的物理归属。
export function parsePiSquareBootstrapPointer(value: unknown): PiSquareBootstrapPointer | null {
	if (
		!isRecord(value) ||
		value.product !== PRODUCT ||
		value.schemaVersion !== BOOTSTRAP_POINTER_SCHEMA_VERSION ||
		!nonEmpty(value.bootstrapId) ||
		!nonEmpty(value.updatedAt) ||
		(value.updateDirsFollowHome !== undefined && typeof value.updateDirsFollowHome !== "boolean") ||
		"legacyCleanupItems" in value ||
		"legacyUserDataDir" in value ||
		"tengenHome" in value
	)
		return null;
	try {
		const target = (field: string, idField: string) => {
			const path = value[field];
			if (path === undefined && value[idField] === undefined) return undefined;
			if (!nonEmpty(path) || !nonEmpty(value[idField])) throw new Error("Invalid pi-square target");
			return storagePath(path);
		};
		return {
			schemaVersion: BOOTSTRAP_POINTER_SCHEMA_VERSION,
			piSquareHome: target("piSquareHome", "homeId"),
			updateDirsFollowHome: value.updateDirsFollowHome,
			updateCacheDir: target("updateCacheDir", "cacheId"),
			updateStoreRoot: target("updateStoreRoot", "storeId"),
			updatedAt: value.updatedAt,
		};
	} catch {
		return null;
	}
}

function readBootstrap(name: string, options: BootstrapResolveOptions) {
	const owner = storageRoot(getBootstrapDirectory(options), "bootstrap", "optional");
	if (!owner) return undefined;
	const document = readStorageJson(join(owner.root, name));
	if (document && document.bootstrapId !== owner.id) throw new Error("Invalid pi-square bootstrap ownership");
	return document;
}

function verifyRoot(path: string | undefined, kind: RootKind, id: unknown): void {
	if (path && storageRoot(path, kind, "open").id !== id) throw new Error("Invalid pi-square target ownership");
}

export function readPiSquareBootstrapPointer(options: BootstrapResolveOptions = {}): PiSquareBootstrapPointer | null {
	const raw = readBootstrap(BOOTSTRAP_POINTER_FILE_NAME, options);
	if (!raw) return null;
	const pointer = parsePiSquareBootstrapPointer(raw);
	if (!pointer) throw new Error("Invalid pi-square bootstrap pointer");
	verifyRoot(pointer.piSquareHome, "home", raw.homeId);
	verifyRoot(pointer.updateCacheDir, "update-cache", raw.cacheId);
	verifyRoot(pointer.updateStoreRoot, "update-store", raw.storeId);
	return pointer;
}

export function writePiSquareBootstrapPointer(
	pointer: Omit<PiSquareBootstrapPointer, "schemaVersion" | "updatedAt"> & { updatedAt?: string },
	options: BootstrapResolveOptions = {},
): PiSquareBootstrapPointer {
	const path = (value?: string) =>
		value === undefined ? undefined : storagePath(value, options.homeDir ?? homedir());
	const piSquareHome = path(pointer.piSquareHome);
	const updateCacheDir = path(pointer.updateCacheDir);
	const updateStoreRoot = path(pointer.updateStoreRoot);
	if ("legacyCleanupItems" in pointer || "legacyUserDataDir" in pointer || "tengenHome" in pointer)
		throw new Error("Invalid pi-square bootstrap pointer");
	readPiSquareBootstrapPointer(options);
	const dir = getBootstrapDirectory(options);
	const owner = storageRoot(dir, "bootstrap", "initialize");
	const document = {
		schemaVersion: BOOTSTRAP_POINTER_SCHEMA_VERSION,
		product: PRODUCT,
		bootstrapId: owner.id,
		piSquareHome,
		homeId: piSquareHome && storageRoot(piSquareHome, "home", "initialize").id,
		updateDirsFollowHome: pointer.updateDirsFollowHome,
		updateCacheDir,
		cacheId: updateCacheDir && storageRoot(updateCacheDir, "update-cache", "initialize").id,
		updateStoreRoot,
		storeId: updateStoreRoot && storageRoot(updateStoreRoot, "update-store", "initialize").id,
		updatedAt: pointer.updatedAt ?? new Date().toISOString(),
	};
	const normalized = parsePiSquareBootstrapPointer(document);
	if (!normalized) throw new Error("Invalid pi-square bootstrap pointer");
	writeStorageJson(owner, BOOTSTRAP_POINTER_FILE_NAME, document);
	return normalized;
}

export function getDefaultUpdateCacheDir(options: BootstrapResolveOptions = {}): string {
	const env = options.env ?? process.env;
	const platform = options.platform ?? process.platform;
	const home = options.homeDir ?? homedir();
	if (platform === "win32")
		return storagePath(join(env.LOCALAPPDATA?.trim() || join(home, "AppData", "Local"), "pi-square-updater"));
	if (platform === "darwin") return storagePath(join(home, "Library", "Caches", "pi-square-updater"));
	return storagePath(join(env.XDG_CACHE_HOME?.trim() || join(home, ".cache"), "pi-square-updater"));
}

export function getDefaultWindowsUpdateStoreRoot(options: BootstrapResolveOptions = {}): string {
	const env = options.env ?? process.env;
	const local = env.LOCALAPPDATA?.trim() || join(options.homeDir ?? homedir(), "AppData", "Local");
	return storagePath(join(local, PRODUCT));
}

function resolveUpdateRoot(
	home: string,
	kind: "update-cache" | "update-store",
	options: BootstrapResolveOptions,
): string {
	const env = options.env ?? process.env;
	const cache = kind === "update-cache";
	const isolated = env[PI_SQUARE_CONFIG_DIR_ENV]?.trim() || env[PI_SQUARE_HOME_ENV]?.trim();
	const owner = storageRoot(home, "home", "open");
	const pointer = isolated ? null : readPiSquareBootstrapPointer(options);
	if (pointer?.piSquareHome && relative(pointer.piSquareHome, owner.root) !== "")
		throw new Error("Invalid pi-square update home");
	const explicit = cache ? pointer?.updateCacheDir : pointer?.updateStoreRoot;
	const follow =
		pointer?.updateDirsFollowHome === true ||
		(pointer?.piSquareHome && !(pointer.updateDirsFollowHome === false && explicit));
	if (follow || isolated) {
		return storageRoot(join(owner.root, "updates", cache ? "cache" : "store"), kind, "initialize").root;
	}
	if (explicit) return explicit;
	return storageRoot(
		cache ? getDefaultUpdateCacheDir(options) : getDefaultWindowsUpdateStoreRoot(options),
		kind,
		"initialize",
	).root;
}

export function resolveUpdateCacheDir(resolvedPiSquareHome: string, options: BootstrapResolveOptions = {}): string {
	return resolveUpdateRoot(resolvedPiSquareHome, "update-cache", options);
}

export function resolveWindowsUpdateStoreRoot(
	resolvedPiSquareHome: string,
	options: BootstrapResolveOptions = {},
): string {
	return resolveUpdateRoot(resolvedPiSquareHome, "update-store", options);
}
