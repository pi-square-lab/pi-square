import { join } from "node:path";
import { getPiSquareHomePath } from "@pi-square/action-rpc";
import { vi } from "vitest";

/** 必须在写入任何配置之前登记空根。子进程只继承产品根，不能单独替换 Agent 路径。 */
export function registerCliHome(root: string) {
	const home = getPiSquareHomePath({ env: { PI_SQUARE_HOME: join(root, "home") } });
	return { home, agentDir: join(home, "agent") };
}

/** 进程内测试也隔离系统用户目录，避免读取开发机的用户资源。由调用方在清理时恢复环境。 */
export function useCliHome(root: string) {
	const paths = registerCliHome(root);
	vi.stubEnv("HOME", root);
	vi.stubEnv("USERPROFILE", root);
	vi.stubEnv("APPDATA", join(root, "app-data"));
	vi.stubEnv("LOCALAPPDATA", join(root, "local-app-data"));
	vi.stubEnv("PI_SQUARE_HOME", paths.home);
	return paths;
}
