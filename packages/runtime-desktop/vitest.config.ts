import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
	resolve: {
		alias: [
			{
				find: "@pi-square/runtime-core/configuration",
				replacement: fileURLToPath(new URL("../runtime-core/src/configuration/index.ts", import.meta.url)),
			},
			{
				find: "@pi-square/runtime-core/observation",
				replacement: fileURLToPath(new URL("../runtime-core/src/observation/index.ts", import.meta.url)),
			},
			{
				find: "@pi-square/runtime-node/conversation/legacy",
				replacement: fileURLToPath(new URL("../runtime-node/src/conversation/legacy.ts", import.meta.url)),
			},
			{
				find: "@pi-square/agent-core",
				replacement: fileURLToPath(new URL("../agent/src/index.ts", import.meta.url)),
			},
			{
				find: "@pi-square/ecosystem-adapter/hooks",
				replacement: fileURLToPath(new URL("../ecosystem-adapter/src/hooks/index.ts", import.meta.url)),
			},
			{
				find: "@pi-square/ecosystem-adapter",
				replacement: fileURLToPath(new URL("../ecosystem-adapter/src/index.ts", import.meta.url)),
			},
			{
				find: "@pi-square/coding-agent/bootstrap",
				replacement: fileURLToPath(new URL("../coding-agent/src/public-api/bootstrap.ts", import.meta.url)),
			},
			{
				find: "#test/coding-agent-comparison",
				replacement: fileURLToPath(new URL("../coding-agent/test/fixtures/comparison-composition.ts", import.meta.url)),
			},
			{
				find: "@pi-square/coding-agent/composition",
				replacement: fileURLToPath(new URL("../coding-agent/src/composition/index.ts", import.meta.url)),
			},
			{
				find: "@pi-square/coding-agent/model-context",
				replacement: fileURLToPath(new URL("../coding-agent/src/public-api/model-context.ts", import.meta.url)),
			},
			{
				find: "@pi-square/coding-agent/historical-sessions",
				replacement: fileURLToPath(
					new URL("../coding-agent/src/public-api/historical-sessions.ts", import.meta.url),
				),
			},
			{
				find: "@pi-square/coding-agent/hooks",
				replacement: fileURLToPath(new URL("../coding-agent/src/public-api/hooks.ts", import.meta.url)),
			},
			{
				find: "@pi-square/coding-agent/host-services",
				replacement: fileURLToPath(new URL("../coding-agent/src/public-api/host-services.ts", import.meta.url)),
			},
			{ find: "@pi-square/ai", replacement: fileURLToPath(new URL("../ai/src/index.ts", import.meta.url)) },
			{
				find: "@pi-square/runtime-core/kernel",
				replacement: fileURLToPath(new URL("../runtime-core/src/kernel/index.ts", import.meta.url)),
			},
			{
				find: "@pi-square/runtime-core/conversation",
				replacement: fileURLToPath(new URL("../runtime-core/src/conversation/index.ts", import.meta.url)),
			},
			{
				find: "@pi-square/runtime-core/sandbox",
				replacement: fileURLToPath(new URL("../runtime-core/src/sandbox/index.ts", import.meta.url)),
			},
			{
				find: "@pi-square/runtime-core/session-extensions",
				replacement: fileURLToPath(
					new URL("../runtime-core/src/session-extensions/index.ts", import.meta.url),
				),
			},
			{
				find: "@pi-square/runtime-core/failures",
				replacement: fileURLToPath(new URL("../runtime-core/src/failures.ts", import.meta.url)),
			},
			{
				find: "@pi-square/runtime-knowledge",
				replacement: fileURLToPath(new URL("../runtime-knowledge/src/index.ts", import.meta.url)),
			},
			{
				find: "@pi-square/runtime-subagents",
				replacement: fileURLToPath(new URL("../runtime-subagents/src/index.ts", import.meta.url)),
			},
			{
				find: "@pi-square/runtime-tools/coding",
				replacement: fileURLToPath(new URL("../runtime-tools/src/coding/index.ts", import.meta.url)),
			},
			{
				find: "@pi-square/runtime-tools",
				replacement: fileURLToPath(new URL("../runtime-tools/src/index.ts", import.meta.url)),
			},
			{
				find: "@pi-square/runtime-storage/conversation",
				replacement: fileURLToPath(new URL("../runtime-storage/src/conversation/index.ts", import.meta.url)),
			},
			{
				find: "@pi-square/runtime-node/conversation",
				replacement: fileURLToPath(new URL("../runtime-node/src/conversation/index.ts", import.meta.url)),
			},
			{
				find: "@pi-square/runtime-node/host",
				replacement: fileURLToPath(new URL("../runtime-node/src/host/index.ts", import.meta.url)),
			},
			{
				find: "@pi-square/runtime-node/sandbox",
				replacement: fileURLToPath(new URL("../runtime-node/src/sandbox/index.ts", import.meta.url)),
			},
			{
				find: "@pi-square/runtime-node/coding",
				replacement: fileURLToPath(new URL("../runtime-node/src/coding/index.ts", import.meta.url)),
			},
			{
				find: "@pi-square/runtime-node/mcp",
				replacement: fileURLToPath(new URL("../runtime-node/src/mcp/index.ts", import.meta.url)),
			},
			{
				find: "@pi-square/runtime-core",
				replacement: fileURLToPath(new URL("../runtime-core/src/index.ts", import.meta.url)),
			},
			{
				find: "@pi-square/runtime-mcp/auth",
				replacement: fileURLToPath(new URL("../runtime-mcp/src/auth/index.ts", import.meta.url)),
			},
			{
				find: "@pi-square/runtime-mcp/client",
				replacement: fileURLToPath(new URL("../runtime-mcp/src/client/index.ts", import.meta.url)),
			},
			{
				find: "@pi-square/runtime-mcp/config",
				replacement: fileURLToPath(new URL("../runtime-mcp/src/config/index.ts", import.meta.url)),
			},
			{
				find: "@pi-square/runtime-mcp/protocol",
				replacement: fileURLToPath(new URL("../runtime-mcp/src/protocol/index.ts", import.meta.url)),
			},
			{
				find: "@pi-square/runtime-mcp",
				replacement: fileURLToPath(new URL("../runtime-mcp/src/index.ts", import.meta.url)),
			},
		],
	},
	test: {
		environment: "node",
	},
});
