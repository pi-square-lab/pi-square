import { describe, expect, it, vi } from "vitest";
import { runCodingAgentCliControl } from "../src/coding-agent-cli-control.js";
import { runCli } from "../src/index.js";

describe("Durable CLI package boundary", () => {
	it.each(
		[
			["install", "./packages/local-package"],
			["install", "--help"],
			["remove", "./packages/local-package/"],
			["update", "npm:example"],
			["list"],
			["--export", "old.jsonl"],
		].map((args) => ({ args })),
	)("$args 不解析外部包、配置或旧历史", async ({ args }) => {
		const createBootstrap = vi.fn();
		await expect(runCodingAgentCliControl(args, { createBootstrap })).rejects.toThrow(/unavailable/);
		await expect(runCli(["agent", ...args])).rejects.toThrow(/unavailable/);
		expect(createBootstrap).not.toHaveBeenCalled();
	});
});
