import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { Api, Model } from "@pi-square/ai";

export const input = { text: "Check the private operation receipt", messageId: "probe-input" };
export const target = "offline-probe/v1";
export const receipt = "offline operation confirmed";
export const answer = "offline history confirmed";
export const model: Model<Api> = {
	provider: "offline-probe",
	id: "fixed",
	name: "Isolated artifact probe",
	api: "openai-responses",
	baseUrl: "https://offline.invalid",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 32000,
	maxTokens: 1024,
};

export function probeScope(id: string) {
	if (!/^[a-f0-9]{32}$/.test(id)) throw new Error("Invalid offline probe ID");
	return {
		family: `probe-${id}`,
		subject: "artifact-probe",
		agentId: "offline-probe",
		revision: target,
		// Windows 上还需容纳 64 位族键和 SQLite 相邻文件。只缩短前缀，保留完整随机 ID。
		cwd: join(realpathSync.native(process.cwd()), `.p-${id}`),
	};
}

// 不接受目录、连接参数或模型配置。仅允许本次自检创建并标记、由当前 IPC 父进程持有的专属目录。
export function childScope(role: "host" | "worker") {
	if (
		!process.connected ||
		!process.send ||
		process.env.PI_SQUARE_DURABLE_ROLE !== role ||
		process.argv.length !== 3
	) {
		throw new Error("Expected private probe IPC");
	}
	const scope = probeScope(process.argv[2]);
	const marker = join(scope.cwd, "owner");
	if (realpathSync.native(scope.cwd) !== scope.cwd) throw new Error("Invalid probe directory");
	const info = lstatSync(marker);
	if (!info.isFile() || info.nlink !== 1 || info.size > 32 || readFileSync(marker, "utf8") !== String(process.ppid)) {
		throw new Error("Unknown probe owner");
	}
	return scope;
}
