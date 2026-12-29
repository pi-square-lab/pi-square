import { describe, expect, it } from "vitest";
import { findRuntimeCodingAgentIndependenceViolations } from "./check-runtime-coding-agent-independence.mjs";

describe("Runtime Coding Agent independence guard", () => {
	it("accepts Runtime packages that depend only on lower-level contracts", () => {
		expect(
			findRuntimeCodingAgentIndependenceViolations({
				manifests: [
					{
						path: "packages/runtime-tools/package.json",
						content: { dependencies: { "@pi-square/runtime-core": "workspace:*" } },
					},
				],
				files: [
					{
						path: "packages/runtime-tools/test/tool.test.ts",
						text: 'import { createRuntime } from "@pi-square/runtime-core";',
					},
				],
			}),
		).toEqual([]);
	});

	it("rejects manifest, test, and configuration backedges", () => {
		expect(
			findRuntimeCodingAgentIndependenceViolations({
				manifests: [
					{
						path: "packages/runtime-tools/package.json",
						content: { devDependencies: { "@pi-square/coding-agent": "workspace:*" } },
					},
				],
				files: [
					{
						path: "packages/runtime-tools/test/tool.test.ts",
						text: 'import { host } from "@pi-square/coding-agent/host";',
					},
					{
						path: "packages/runtime-tools/vitest.config.ts",
						text: 'const alias = "@pi-square/coding-agent/host";',
					},
				],
			}),
		).toEqual([
			"packages/runtime-tools/package.json: devDependencies must not declare @pi-square/coding-agent",
			"packages/runtime-tools/test/tool.test.ts:1: Runtime package file depends on @pi-square/coding-agent",
			"packages/runtime-tools/vitest.config.ts:1: Runtime package file depends on @pi-square/coding-agent",
		]);
	});
});
