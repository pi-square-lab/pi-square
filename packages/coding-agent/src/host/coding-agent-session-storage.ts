import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { toPortablePiSquarePath } from "@pi-square/action-rpc";
import { getAgentDir } from "./node-config.js";

function encodeShardKey(value: string): string {
	return `--${value.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

/** 按便携路径（PI_SQUARE_HOME 内部路径归一化为 `$PI_SQUARE_HOME/...`）编码的分片目录。 */
export function portableCodingAgentSessionShardPath(cwd: string, agentDir: string = getAgentDir()): string {
	const piSquareHome = dirname(agentDir);
	const portableCwd = toPortablePiSquarePath(cwd, piSquareHome);
	return join(agentDir, "sessions", encodeShardKey(portableCwd));
}

/**
 * 某个工作目录对应的会话分片目录（`<agentDir>/sessions/--<编码后的 cwd>--`）。
 *
 * 只使用本产品分片；不能因为存在旧目录就改变落点或探测旧会话。
 *
 * 纯路径计算，**不建目录**——供只需要知道落点的调用方（会话目录发现、清理、诊断）
 * 使用，避免枚举全部项目时顺手在磁盘上撒一堆空目录。未传 `agentDir` 时使用全局目录。
 */
export function codingAgentSessionShardPath(cwd: string, agentDir: string = getAgentDir()): string {
	return portableCodingAgentSessionShardPath(cwd, agentDir);
}

/** 解析本产品的会话目录。显式路径仍由调用方核实物理归属。 */
export function resolveCodingAgentSessionDir(cwd: string, sessionDir?: string, agentDir?: string): string {
	if (sessionDir) return sessionDir;
	const resolved = codingAgentSessionShardPath(cwd, agentDir);
	if (!existsSync(resolved)) mkdirSync(resolved, { recursive: true });
	return resolved;
}
