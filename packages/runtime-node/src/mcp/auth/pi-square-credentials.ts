/**
 * 读取 pi-square 客户端下沉的登录态。
 *
 * 桌面端登录、刷新、登出时都会把当前 access token 写进 `~/.pi-square/auth.json`
 * （见 desktop-app 的 credential-store），这是宿主与外部进程之间唯一的凭据契约：
 * 不去翻客户端的 settings.json，免得把「客户端配置文件的内部结构」变成外部契约。
 *
 * 每次调用都重读文件而不做缓存：token 会轮换，缓存住就等于把过期凭据钉死在
 * 连接上——这正是内建 MCP 从静态 header 改为按请求解析的原因。
 */

import { basename, dirname, join } from "node:path";
import { getPiSquareHomePath, readPiSquareHomeAuth } from "@pi-square/action-rpc";

export interface PiSquareCredentials {
	/** 服务根，不含 API 前缀 */
	baseUrl: string;
	/** access token，作 Bearer 用 */
	token: string;
}

export const PI_SQUARE_API_PREFIX = "/api/v1";

/** 只有受管 Agent 的父级用户根可以提供产品凭据；任意工作目录不能触发默认根探测。 */
export function loadAgentMcpCredentials(agentDir: string): PiSquareCredentials | null {
	if (basename(agentDir) !== "agent") return null;
	return loadPiSquareCredentials(dirname(agentDir));
}

/** 凭据文件路径：`~/.pi-square/auth.json`，显式运行时目录或 PI_SQUARE_HOME 可覆盖根目录。 */
export function piSquareCredentialsPath(piSquareHome?: string): string {
	const home = piSquareHome ?? getPiSquareHomePath();
	return join(home, "auth.json");
}

/**
 * 归一 baseUrl 为**服务根**（不含 API 前缀），拼接一律交给 piSquareApiUrl。
 *
 * 必须容忍两种写法：桌面端注入的 `PI_SQUARE_SERVER_URL` 本身就带 `/api/v1`，
 * 而手工设 `PI_SQUARE_API_BASE_URL` 的人通常只写到域名。两者不统一就会拼出
 * `/api/v1/api/v1/...` 而 404。
 */
export function normalizePiSquareBaseUrl(raw: string): string {
	return raw.replace(/\/+$/, "").replace(/\/api\/v\d+$/, "");
}

/** 由服务根与端点路径拼出完整 URL。 */
export function piSquareApiUrl(baseUrl: string, path: string): string {
	return `${normalizePiSquareBaseUrl(baseUrl)}${PI_SQUARE_API_PREFIX}${path}`;
}

/**
 * 读取凭据。环境变量 > 凭据文件；两者都缺时返回 null。
 *
 * 环境变量优先是为 CI 与本地联调留的口子，也让本模块无需真实登录即可测试。
 */
export function loadPiSquareCredentials(piSquareHome?: string): PiSquareCredentials | null {
	const envToken = process.env.PI_SQUARE_API_TOKEN?.trim();
	const envBase = process.env.PI_SQUARE_API_BASE_URL?.trim() || process.env.PI_SQUARE_SERVER_URL?.trim();
	// 显式环境认证必须是完整的一对，不能将文件令牌接到环境指定的另一个地址。
	if (envToken || envBase) {
		return envToken && envBase ? { baseUrl: normalizePiSquareBaseUrl(envBase), token: envToken } : null;
	}
	let record: Record<string, unknown> | undefined;
	try {
		record = readPiSquareHomeAuth(piSquareHome);
	} catch {
		// 未登记、损坏、离线或被替换均按未登录处理，不能去其他目录寻找凭据。
		return null;
	}
	const token = typeof record?.token === "string" ? record.token.trim() : "";
	const baseUrl = typeof record?.baseUrl === "string" ? record.baseUrl.trim() : "";
	if (!token || !baseUrl) return null;

	return { baseUrl: normalizePiSquareBaseUrl(baseUrl), token };
}
