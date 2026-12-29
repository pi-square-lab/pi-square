import { lstatSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
	type BootstrapResolveOptions,
	getBootstrapDirectory,
	getPiSquareHomeEnvOverride,
	getPiSquareHomePath,
	readPiSquareBootstrapPointer,
	readStorageHomeId,
	resolveUpdateCacheDir,
	resolveWindowsUpdateStoreRoot,
	writePiSquareBootstrapPointer,
} from "@pi-square/action-rpc";
import type { StorageLocationOverview, UpdateCacheDirConfigRequest } from "../../shared/storage.js";

export interface StorageLocationOverviewDeps {
	readonly piSquareHome: string;
	readonly userDataDir: string;
	readonly bootstrapOptions?: BootstrapResolveOptions;
}

type Location = Omit<StorageLocationOverviewDeps, "userDataDir">;

function currentLocation({ piSquareHome, bootstrapOptions }: Location) {
	// 缺失或被替换的根不得由设置入口重新登记。
	readStorageHomeId(piSquareHome);
	if (getPiSquareHomePath(bootstrapOptions) !== piSquareHome) throw new Error("Unexpected pi-square home");
	const envOverride = getPiSquareHomeEnvOverride(bootstrapOptions?.env);
	const pointer = envOverride ? null : readPiSquareBootstrapPointer(bootstrapOptions);
	return { envOverride, pointer };
}

export function getStorageLocationOverview(deps: StorageLocationOverviewDeps): StorageLocationOverview {
	const { piSquareHome, userDataDir, bootstrapOptions } = deps;
	if (userDataDir !== join(piSquareHome, "electron-user-data")) throw new Error("Unexpected pi-square profile");
	const { envOverride, pointer } = currentLocation(deps);
	const profile = lstatSync(userDataDir, { throwIfNoEntry: false });
	if (profile && !profile.isDirectory()) throw new Error("Invalid pi-square profile");
	const platform = bootstrapOptions?.platform ?? process.platform;
	return {
		piSquareHome,
		userDataDir,
		envOverride,
		updateCacheDir: resolveUpdateCacheDir(piSquareHome, bootstrapOptions),
		...(platform === "win32" && { updateStoreRoot: resolveWindowsUpdateStoreRoot(piSquareHome, bootstrapOptions) }),
		updateDirsFollowHome: !!envOverride || (pointer?.updateDirsFollowHome ?? !!pointer?.piSquareHome),
	};
}

function contains(parent: string, child: string): boolean {
	const path = relative(parent, child);
	return !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
}

export function updateCacheDirConfig(request: UpdateCacheDirConfigRequest, deps: Location): void {
	const { piSquareHome, bootstrapOptions } = deps;
	const { envOverride, pointer } = currentLocation(deps);
	// 隔离启动不会读取通用指针，因此也不能借其写入另一个实例的配置。
	if (envOverride) throw new Error("Isolated pi-square cache follows its home");
	const custom = request.customDir?.trim();
	if (!request.followHome) {
		if (!custom || !isAbsolute(custom) || resolve(custom) !== custom)
			throw new Error("Invalid update cache directory");
		for (const root of [piSquareHome, getBootstrapDirectory(bootstrapOptions), pointer?.updateStoreRoot]) {
			if (root && (contains(root, custom) || contains(custom, root)))
				throw new Error("Overlapping update cache directory");
		}
	}
	// action-rpc 校验目标的用途、物理身份及链接，并原子发布指针。绝不搬移或登记清理原缓存。
	writePiSquareBootstrapPointer(
		{
			piSquareHome: pointer?.piSquareHome,
			updateDirsFollowHome: request.followHome,
			updateCacheDir: request.followHome ? undefined : custom,
			updateStoreRoot: request.followHome ? undefined : pointer?.updateStoreRoot,
		},
		bootstrapOptions,
	);
}
