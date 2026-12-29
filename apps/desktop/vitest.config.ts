import { resolve } from "node:path";
import { coverageConfigDefaults, defineConfig } from "vitest/config";

const codingAgentSrc = resolve(import.meta.dirname, "../../packages/coding-agent/src");

export default defineConfig({
	// Keep the package-local `src/**/*.test.*` include stable regardless of
	// whether Vitest is launched from this package or the monorepo root.
	root: import.meta.dirname,
	resolve: {
		alias: [
			{ find: /^@pi-square\/agent-team$/, replacement: resolve(import.meta.dirname, "../../packages/agent-team/src/index.ts") },
			{ find: "@pi-square/runtime-telemetry/langfuse", replacement: resolve(import.meta.dirname, "../../packages/runtime-telemetry/src/langfuse.ts") },
			{ find: "@pi-square/runtime-telemetry", replacement: resolve(import.meta.dirname, "../../packages/runtime-telemetry/src/index.ts") },
			{
				find: "@pi-square/runtime-core/configuration",
				replacement: resolve(import.meta.dirname, "../../packages/runtime-core/src/configuration/index.ts"),
			},
			{
				find: "@pi-square/runtime-core/observation",
				replacement: resolve(import.meta.dirname, "../../packages/runtime-core/src/observation/index.ts"),
			},
			{
				find: "@pi-square/runtime-node/conversation/legacy",
				replacement: resolve(import.meta.dirname, "../../packages/runtime-node/src/conversation/legacy.ts"),
			},
			{ find: "@", replacement: resolve(import.meta.dirname, "./src") },
			{ find: "@shared", replacement: resolve(import.meta.dirname, "./src/renderer/shared") },
			{ find: "@domains", replacement: resolve(import.meta.dirname, "./src/renderer/domains") },
			{ find: "@cloud", replacement: resolve(import.meta.dirname, "./src/renderer/cloud") },
			{
				find: "@pi-square-lab/plugin-sdk/manifest",
				replacement: resolve(import.meta.dirname, "../../packages/plugins/plugin-sdk/src/manifest.ts"),
			},
			{
				find: "@pi-square/ai/reasoning-presets",
				replacement: resolve(import.meta.dirname, "../../packages/ai/src/reasoning-presets.ts"),
			},
			{ find: "@pi-square/ai/testing", replacement: resolve(import.meta.dirname, "../../packages/ai/src/testing/index.ts") },
			{ find: "@pi-square/ai/protocol", replacement: resolve(import.meta.dirname, "../../packages/ai/src/protocol/index.ts") },
			{ find: "@pi-square/ai/proxy", replacement: resolve(import.meta.dirname, "../../packages/ai/src/utils/proxy-config.ts") },
			{ find: "@pi-square/ai", replacement: resolve(import.meta.dirname, "../../packages/ai/src/index.ts") },
			{ find: "@pi-square/agent-core", replacement: resolve(import.meta.dirname, "../../packages/agent/src/index.ts") },
			{
				find: "@pi-square/coding-agent/host",
				replacement: resolve(import.meta.dirname, "../../packages/coding-agent/src/host/tool-environment/node/index.ts"),
			},
			{
				find: "@pi-square/coding-agent/codemode",
				replacement: resolve(import.meta.dirname, "../../packages/coding-agent/src/public-api/codemode.ts"),
			},
			{
				find: "#test/coding-agent-comparison",
				replacement: resolve(import.meta.dirname, "../../packages/coding-agent/test/fixtures/comparison-composition.ts"),
			},
			{
				find: "@pi-square/coding-agent/composition",
				replacement: resolve(import.meta.dirname, "../../packages/coding-agent/src/composition/index.ts"),
			},
			{
				find: "@pi-square/coding-agent/model-context",
				replacement: resolve(import.meta.dirname, "../../packages/coding-agent/src/public-api/model-context.ts"),
			},
			{
				find: "@pi-square/coding-agent/session-extensions",
				replacement: resolve(import.meta.dirname, "../../packages/coding-agent/src/public-api/session-extensions.ts"),
			},
			{
				find: "@pi-square/coding-agent/function-extensions",
				replacement: resolve(import.meta.dirname, "../../packages/coding-agent/src/public-api/function-extensions.ts"),
			},
			{
				find: "@pi-square/coding-agent/plugin-runtime",
				replacement: resolve(import.meta.dirname, "../../packages/coding-agent/src/public-api/plugin-runtime.ts"),
			},
			{
				find: "@pi-square/coding-agent/bootstrap",
				replacement: resolve(import.meta.dirname, "../../packages/coding-agent/src/public-api/bootstrap.ts"),
			},
			{ find: "@pi-square/coding-agent/config", replacement: resolve(import.meta.dirname, "../../packages/coding-agent/src/config.ts") },
			{
				find: "@pi-square/coding-agent/extensions",
				replacement: resolve(import.meta.dirname, "../../packages/coding-agent/src/public-api/extensions.ts"),
			},
			{
				find: "@pi-square/coding-agent/host-services",
				replacement: resolve(import.meta.dirname, "../../packages/coding-agent/src/public-api/host-services.ts"),
			},
			{
				find: "@pi-square/coding-agent/hooks",
				replacement: resolve(import.meta.dirname, "../../packages/coding-agent/src/public-api/hooks.ts"),
			},
			{
				find: "@pi-square/coding-agent/historical-sessions",
				replacement: resolve(import.meta.dirname, "../../packages/coding-agent/src/public-api/historical-sessions.ts"),
			},
			{
				find: "@pi-square/coding-agent/profile",
				replacement: resolve(import.meta.dirname, "../../packages/coding-agent/src/public-api/profile.ts"),
			},
			{
				find: "@pi-square/coding-agent/cli-guidance",
				replacement: resolve(import.meta.dirname, "../../packages/coding-agent/src/public-api/cli-guidance.ts"),
			},
			{
				find: "@pi-square/coding-agent/resources",
				replacement: resolve(import.meta.dirname, "../../packages/coding-agent/src/public-api/resources.ts"),
			},
			{
				find: "@pi-square/coding-agent/rpc",
				replacement: resolve(import.meta.dirname, "../../packages/coding-agent/src/public-api/rpc.ts"),
			},
			{
				find: "@pi-square/coding-agent/runtime",
				replacement: resolve(import.meta.dirname, "../../packages/coding-agent/src/public-api/runtime.ts"),
			},
			{
				find: "@pi-square/coding-agent/settings",
				replacement: resolve(import.meta.dirname, "../../packages/coding-agent/src/public-api/settings.ts"),
			},
			{ find: /^@pi-square\/coding-agent\/(.+)\.js$/, replacement: `${codingAgentSrc}/$1.ts` },
			{ find: "@pi-square/coding-agent", replacement: resolve(import.meta.dirname, "../../packages/coding-agent/src/index.ts") },
			{
				find: "@pi-square/runtime-core/kernel",
				replacement: resolve(import.meta.dirname, "../../packages/runtime-core/src/kernel/index.ts"),
			},
			{
				find: "@pi-square/runtime-core/conversation",
				replacement: resolve(import.meta.dirname, "../../packages/runtime-core/src/conversation/index.ts"),
			},
			{
				find: "@pi-square/runtime-core/failures",
				replacement: resolve(import.meta.dirname, "../../packages/runtime-core/src/failures.ts"),
			},
			{
				find: "@pi-square/runtime-core/sandbox",
				replacement: resolve(import.meta.dirname, "../../packages/runtime-core/src/sandbox/index.ts"),
			},
			{
				find: "@pi-square/runtime-core/session-extensions",
				replacement: resolve(import.meta.dirname, "../../packages/runtime-core/src/session-extensions/index.ts"),
			},
			{
				find: "@pi-square/runtime-core/turn-file-changes",
				replacement: resolve(import.meta.dirname, "../../packages/runtime-core/src/turn-file-changes.ts"),
			},
			{ find: "@pi-square/runtime-core", replacement: resolve(import.meta.dirname, "../../packages/runtime-core/src/index.ts") },
			{ find: "@pi-square/runtime-desktop", replacement: resolve(import.meta.dirname, "../../packages/runtime-desktop/src/index.ts") },
			{ find: "@pi-square/runtime-mcp/auth", replacement: resolve(import.meta.dirname, "../../packages/runtime-mcp/src/auth/index.ts") },
			{
				find: "@pi-square/runtime-mcp/browser",
				replacement: resolve(import.meta.dirname, "../../packages/runtime-mcp/src/browser/index.ts"),
			},
			{ find: "@pi-square/runtime-mcp/client", replacement: resolve(import.meta.dirname, "../../packages/runtime-mcp/src/client/index.ts") },
			{ find: "@pi-square/runtime-mcp/config", replacement: resolve(import.meta.dirname, "../../packages/runtime-mcp/src/config/index.ts") },
			{
				find: "@pi-square/runtime-mcp/protocol",
				replacement: resolve(import.meta.dirname, "../../packages/runtime-mcp/src/protocol/index.ts"),
			},
			{ find: "@pi-square/runtime-mcp", replacement: resolve(import.meta.dirname, "../../packages/runtime-mcp/src/index.ts") },
			{
				find: "@pi-square/runtime-knowledge",
				replacement: resolve(import.meta.dirname, "../../packages/runtime-knowledge/src/index.ts"),
			},
			{
				find: "@pi-square/runtime-storage/conversation",
				replacement: resolve(import.meta.dirname, "../../packages/runtime-storage/src/conversation/index.ts"),
			},
			{
				find: "@pi-square/runtime-node/conversation",
				replacement: resolve(import.meta.dirname, "../../packages/runtime-node/src/conversation/index.ts"),
			},
			{
				find: "@pi-square/runtime-node/host",
				replacement: resolve(import.meta.dirname, "../../packages/runtime-node/src/host/index.ts"),
			},
			{
				find: "@pi-square/runtime-node/image-generation",
				replacement: resolve(import.meta.dirname, "../../packages/runtime-node/src/image-generation/index.ts"),
			},
			{
				find: "@pi-square/runtime-node/sandbox",
				replacement: resolve(import.meta.dirname, "../../packages/runtime-node/src/sandbox/index.ts"),
			},
			{
				find: "@pi-square/runtime-node/coding",
				replacement: resolve(import.meta.dirname, "../../packages/runtime-node/src/coding/index.ts"),
			},
			{
				find: "@pi-square/runtime-node/mcp",
				replacement: resolve(import.meta.dirname, "../../packages/runtime-node/src/mcp/index.ts"),
			},
			{
				find: "@pi-square/runtime-subagents",
				replacement: resolve(import.meta.dirname, "../../packages/runtime-subagents/src/index.ts"),
			},
			{
				find: "@pi-square/remote-control",
				replacement: resolve(import.meta.dirname, "../../packages/remote-control/src/index.ts"),
			},
			{
				find: "@pi-square/runtime-tools/coding",
				replacement: resolve(import.meta.dirname, "../../packages/runtime-tools/src/coding/index.ts"),
			},
			{
				find: "@pi-square/runtime-tools",
				replacement: resolve(import.meta.dirname, "../../packages/runtime-tools/src/index.ts"),
			},
		],
	},
	test: {
		environment: "node",
		// Git Bash loopback tests launch real processes. Keep hosted Windows runners
		// below their resource ceiling so unrelated files do not time out together;
		// local development retains the faster limit.
		maxWorkers: process.platform === "win32" ? (process.env.CI ? 2 : 8) : undefined,
		// .tsx 用于 renderer 组件测试；这类文件各自用 `@vitest-environment jsdom` docblock
		// 声明 DOM 环境，其余测试继续跑在 node 环境里。
		include: ["src/**/*.test.{ts,tsx}", "scripts/**/*.test.ts"],
		setupFiles: ["src/test/setup.ts"],
		// Opt-in via `bun run test:coverage` only; default `test` is unchanged.
		// Full src denominator is intentional — low totals reflect thin unit coverage,
		// not a trimmed include list. UI still relies on verify:ui:*, not V8.
		coverage: {
			provider: "v8",
			reporter: ["text", "html", "lcov"],
			reportsDirectory: "./coverage",
			reportOnFailure: true,
			// Honest full-src denominator; low totals reflect thin unit coverage.
			include: ["src/**/*.{ts,tsx}"],
			exclude: [...coverageConfigDefaults.exclude],
		},
	},
});
