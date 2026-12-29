import { rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { type BootstrapResolveOptions, readPiSquareBootstrapPointer } from "./home-pointer.js";
import {
	assertStorageSegment,
	checkStorageFile,
	DEFAULT_CONFIG_DIR_NAME,
	PI_SQUARE_CONFIG_DIR_ENV,
	PI_SQUARE_HOME_ENV,
	PRODUCT,
	readStorageJson,
	storagePath,
	storageRoot,
	writeStorageJson,
} from "./storage-ownership.js";
import type { ActionRpcEndpoint } from "./types.js";

export const ACTION_RPC_ENDPOINT_FILE_ENV = "PI_SQUARE_ACTION_RPC_ENDPOINT_FILE";
export { DEFAULT_CONFIG_DIR_NAME, PI_SQUARE_CONFIG_DIR_ENV, PI_SQUARE_HOME_ENV };
const ENDPOINT_FILE = "action-server.json";

export function getPiSquareHomeEnvOverride(
	env: NodeJS.ProcessEnv = process.env,
): typeof PI_SQUARE_HOME_ENV | typeof PI_SQUARE_CONFIG_DIR_ENV | undefined {
	if (env[PI_SQUARE_HOME_ENV]?.trim()) return PI_SQUARE_HOME_ENV;
	if (env[PI_SQUARE_CONFIG_DIR_ENV]?.trim()) return PI_SQUARE_CONFIG_DIR_ENV;
	return undefined;
}

/** 同一个目录名还会拼接到项目路径下，不能接受路径分隔符。 */
export function getPiSquareConfigDirName(env: NodeJS.ProcessEnv = process.env): string {
	const name = env[PI_SQUARE_CONFIG_DIR_ENV]?.trim() || DEFAULT_CONFIG_DIR_NAME;
	assertStorageSegment(name);
	return name;
}

function resolveHome(options: BootstrapResolveOptions, initialize: boolean) {
	const env = options.env ?? process.env;
	const home = options.homeDir ?? homedir();
	const explicit = env[PI_SQUARE_HOME_ENV]?.trim();
	const pointer = getPiSquareHomeEnvOverride(env) ? null : readPiSquareBootstrapPointer(options);
	const root = explicit
		? storagePath(explicit, home)
		: (pointer?.piSquareHome ?? join(home, getPiSquareConfigDirName(env)));
	// 已发布的指针不是新建许可。丢失的卷或被替换的空目录不能变成新的用户身份。
	return storageRoot(root, "home", initialize && !pointer?.piSquareHome ? "initialize" : "open");
}

/** PI_SQUARE_HOME > PI_SQUARE_CONFIG_DIR > 已验证的指针 > 默认根。首次使用只认空目录。 */
export function getPiSquareHomePath(options: BootstrapResolveOptions = {}): string {
	return resolveHome(options, true).root;
}

/** 清理和扫描只查验现有归属，不可把缺失的根重新登记为本产品。 */
export function readStorageHomeId(home: string): string {
	return storageRoot(home, "home", "open").id;
}

/** 只读本产品根级登录态，不能把 Agent 的模型认证文件当作产品登录态。 */
export function readPiSquareHomeAuth(home?: string): Record<string, unknown> | undefined {
	const owner = home === undefined ? resolveHome({}, false) : storageRoot(home, "home", "open");
	const auth = readStorageJson(join(owner.root, "auth.json"));
	if (readStorageHomeId(owner.root) !== owner.id) throw new Error("Changed pi-square storage ownership");
	return auth;
}

function endpointLocation(options: BootstrapResolveOptions, initialize: boolean) {
	const explicit = (options.env ?? process.env)[ACTION_RPC_ENDPOINT_FILE_ENV]?.trim();
	const override = explicit && storagePath(explicit, options.homeDir ?? homedir());
	const owner = resolveHome(options, initialize);
	const path = join(owner.root, ENDPOINT_FILE);
	if (override && relative(path, override) !== "") throw new Error("Invalid pi-square endpoint path");
	checkStorageFile(path);
	return { owner, path };
}

export function getActionRpcEndpointFilePath(options: BootstrapResolveOptions = {}): string {
	return endpointLocation(options, true).path;
}

function validateEndpoint(input: Record<string, unknown>): ActionRpcEndpoint {
	if (
		input.transport !== "http" ||
		typeof input.url !== "string" ||
		!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(input.url) ||
		Number(input.url.split(":").at(-1)) > 65535 ||
		typeof input.token !== "string" ||
		!/^[\x21-\x7e]+$/.test(input.token)
	)
		throw new Error("Invalid pi-square action server endpoint");
	return { transport: "http", url: input.url, token: input.token };
}

function readEndpoint(location: ReturnType<typeof endpointLocation>): ActionRpcEndpoint | undefined {
	const raw = readStorageJson(location.path);
	if (!raw) return undefined;
	if (raw.schemaVersion !== 1 || raw.product !== PRODUCT || raw.homeId !== location.owner.id) {
		throw new Error("Invalid pi-square endpoint ownership");
	}
	return validateEndpoint(raw);
}

/** 无宿主时保持 ENOENT，不为客户端探测创建数据目录。 */
export async function readActionRpcEndpoint(options: BootstrapResolveOptions = {}): Promise<ActionRpcEndpoint> {
	const endpoint = readEndpoint(endpointLocation(options, false));
	if (!endpoint) throw Object.assign(new Error("No pi-square action server endpoint"), { code: "ENOENT" });
	return endpoint;
}

export function writeActionRpcEndpoint(endpoint: ActionRpcEndpoint, options: BootstrapResolveOptions = {}): void {
	const valid = validateEndpoint({ ...endpoint });
	const location = endpointLocation(options, true);
	readEndpoint(location);
	const { owner } = location;
	writeStorageJson(owner, ENDPOINT_FILE, { schemaVersion: 1, product: PRODUCT, homeId: owner.id, ...valid });
}

/** 老进程退出不能删除新进程刚发布的端点。 */
export function removeActionRpcEndpointIfOwned(
	endpoint: ActionRpcEndpoint,
	options: BootstrapResolveOptions = {},
): void {
	const location = endpointLocation(options, false);
	const current = readEndpoint(location);
	if (
		current &&
		current.transport === endpoint.transport &&
		current.url === endpoint.url &&
		current.token === endpoint.token
	) {
		rmSync(location.path, { force: true });
	}
}
