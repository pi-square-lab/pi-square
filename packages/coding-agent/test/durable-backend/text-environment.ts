import { createBackgroundCommandService } from "@pi-square/runtime-node/coding";
import { expect, onTestFinished, vi } from "vitest";
import type { CodingAgentSessionExecutionEnvironment } from "../../src/composition/index.js";

/** 对齐文本 Worker 的空系统工具集，任何越界尝试即使被模型轮捕获也让测试失败。 */
export function textEnvironment(): CodingAgentSessionExecutionEnvironment {
	const unavailable = vi.fn((): never => {
		throw new Error("Unexpected OS operation in text session");
	});
	onTestFinished(() => {
		expect(unavailable).not.toHaveBeenCalled();
	});
	return {
		registrations: [],
		sandbox: { createToolSet: () => undefined },
		backgroundService: createBackgroundCommandService({
			processOperations: { spawn: unavailable },
			outputStore: { create: unavailable },
		}),
		dispose() {},
	};
}
