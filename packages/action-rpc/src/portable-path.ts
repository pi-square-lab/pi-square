import { isAbsolute, join, relative, resolve, win32 } from "node:path";
import { getPiSquareHomePath } from "./endpoint-file.js";

/**
 * 持久化便携路径前缀令牌。
 * 位于 PI_SQUARE_HOME 内部的路径落盘时编码为 `$PI_SQUARE_HOME/<posix/rel>`，
 * 外部用户目录（如 `D:\Projects\app`）与远端 URI（`ssh://...`）保持原样。
 */
export const PI_SQUARE_HOME_TOKEN = "$PI_SQUARE_HOME";

const URI_SCHEME_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;
const WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:[\\/]/;

function isWindowsPath(value: string): boolean {
	return WINDOWS_DRIVE_PATTERN.test(value) || value.startsWith("\\\\");
}

function normalizeForComparison(value: string, useWin32: boolean): string {
	const resolved = useWin32 ? win32.resolve(value) : resolve(value);
	return useWin32 ? resolved.toLowerCase() : resolved;
}

export function isPortablePiSquarePath(value: string): boolean {
	return (
		value === PI_SQUARE_HOME_TOKEN ||
		value.startsWith(`${PI_SQUARE_HOME_TOKEN}/`) ||
		value.startsWith(`${PI_SQUARE_HOME_TOKEN}\\`)
	);
}

/**
 * 将绝对路径编码为便携路径：
 * - 位于 `home` 内部 → `$PI_SQUARE_HOME` 或 `$PI_SQUARE_HOME/<posix-rel>`
 * - 已是便携路径 / 外部路径 / 远端 URI / 空字符串 → 原样返回
 */
export function toPortablePiSquarePath(inputPath: string, home: string = getPiSquareHomePath()): string {
	if (!inputPath || isPortablePiSquarePath(inputPath) || URI_SCHEME_PATTERN.test(inputPath)) {
		return inputPath;
	}
	const useWin32 = process.platform === "win32" || isWindowsPath(home) || isWindowsPath(inputPath);
	const absoluteInput = useWin32 ? win32.isAbsolute(inputPath) : isAbsolute(inputPath);
	if (!absoluteInput) return inputPath;

	const resolvedHome = useWin32 ? win32.resolve(home) : resolve(home);
	const resolvedInput = useWin32 ? win32.resolve(inputPath) : resolve(inputPath);

	const compareHome = normalizeForComparison(resolvedHome, useWin32);
	const compareInput = normalizeForComparison(resolvedInput, useWin32);
	if (compareInput === compareHome) return PI_SQUARE_HOME_TOKEN;

	const rel = useWin32 ? win32.relative(compareHome, compareInput) : relative(compareHome, compareInput);
	if (
		!rel ||
		rel === ".." ||
		rel.startsWith("..\\") ||
		rel.startsWith("../") ||
		(useWin32 ? win32.isAbsolute(rel) : isAbsolute(rel))
	) {
		return inputPath;
	}

	// 保留原始大小写：从 resolvedHome 与 resolvedInput 计算实际相对路径。
	const originalRel = useWin32 ? win32.relative(resolvedHome, resolvedInput) : relative(resolvedHome, resolvedInput);
	const posixRel = originalRel.replaceAll("\\", "/");
	return `${PI_SQUARE_HOME_TOKEN}/${posixRel}`;
}

/**
 * 将便携路径还原为当前平台本地绝对路径；
 * 非便携路径原样返回；不从其他产品令牌推断路径，不对绝对路径授予访问权限。
 */
export function fromPortablePiSquarePath(storedPath: string, home: string = getPiSquareHomePath()): string {
	if (!storedPath || !isPortablePiSquarePath(storedPath)) return storedPath;
	const useWin32 = process.platform === "win32" || isWindowsPath(home);
	const resolvedHome = useWin32 ? win32.resolve(home) : resolve(home);
	if (storedPath === PI_SQUARE_HOME_TOKEN) return resolvedHome;

	const suffix = storedPath.slice(PI_SQUARE_HOME_TOKEN.length + 1).replaceAll("\\", "/");
	const segments = suffix.split("/").filter((segment) => segment.length > 0 && segment !== ".");
	if (segments.some((segment) => segment === "..")) {
		// 拒绝通过 `..` 逃逸出 PI_SQUARE_HOME。
		return storedPath;
	}
	return segments.length === 0
		? resolvedHome
		: useWin32
			? win32.join(resolvedHome, ...segments)
			: join(resolvedHome, ...segments);
}
