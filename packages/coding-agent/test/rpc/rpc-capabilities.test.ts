import type { RuntimeSessionContextDeliveryController } from "@pi-square/runtime-core";
import { describe, expect, it, vi } from "vitest";
import type { HostBashExecutor } from "../../src/host/command-execution/index.js";
import * as rpc from "../../src/public-api/rpc.js";
import { CodingAgentRpcBashCapability } from "../../src/rpc/rpc-bash-capability.js";

describe("Coding Agent RPC capabilities", () => {
	it("executes user Bash through the injected host boundary and records the unchanged RPC result", async () => {
		const result = {
			output: "rpc output",
			exitCode: 7,
			cancelled: false,
			truncated: false,
		} as const;
		const executor: HostBashExecutor = {
			execute: vi.fn(async () => result),
			executeWithOperations: vi.fn(async () => result),
		};
		const deliver = vi.fn(async () => {});
		const bash = new CodingAgentRpcBashCapability({
			executor,
			readContextDeliveryController: () => ({ deliver }) as unknown as RuntimeSessionContextDeliveryController,
			readShellCommandPrefix: () => "prefix",
			readWorkingDirectory: () => "/workspace",
		});

		await expect(bash.execute("command")).resolves.toEqual(result);
		expect(executor.execute).toHaveBeenCalledWith(
			"prefix\ncommand",
			expect.objectContaining({ signal: expect.any(AbortSignal), cwd: "/workspace" }),
		);
		expect(deliver).toHaveBeenCalledWith(
			[
				expect.objectContaining({
					type: "pi-square.legacy_agent_message",
					modelVisible: true,
					display: true,
				}),
			],
			"record",
		);
	});

	it("RPC 不公开可绕过受管准入的宿主重发器", () => {
		expect(rpc).not.toHaveProperty("CodingAgentSessionTurnRetryController");
	});
});
