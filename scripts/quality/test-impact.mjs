/**
 * Fast, task-scoped test selection for local development and coding agents.
 * CI uses the same file-level selection through test:changed on each supported platform.
 *
 * Usage:
 *   pnpm run test:impact
 *   pnpm run test:impact -- packages/ai/src/provider.ts packages/ai/test/provider.test.ts
 *   pnpm run test:impact --dry-run -- packages/ai/src/provider.ts
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "@typescript/typescript6";
import { changedFiles, isDirectRun, ok, parseFileSelectionArgs, repoRoot, runCommand, walkFiles } from "./lib.mjs";
import { changedDependencyImpacts } from "./lockfile-impact.mjs";
import { buildableTestDependencies, WORKSPACE_PACKAGES } from "./test-impact-workspaces.mjs";

const ROOT_GLOBAL_TEST_FILES = new Set([
	"biome.json",
	"biome.jsonc",
	"pnpm-lock.yaml",
	"pnpm-workspace.yaml",
	"bun.lock",
	"package.json",
	"turbo.json",
	"tsconfig.base.json",
	"tsconfig.json",
]);
const CODE_FILE_PATTERN = /\.(?:[cm]?[jt]sx?)$/i;
const TEST_FILE_PATTERN = /(?:^|\/)(?:test|tests|__tests__)(?:\/|$)|\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const PACKAGE_CONFIG_PATTERN =
	/(?:^|\/)(?:package\.json|vitest\.config\.[cm]?[jt]s|vite\.config\.[cm]?[jt]s|tsconfig(?:\.[^.]+)?\.json)$/i;
const RUNTIME_CONTRACT_PATTERN = /(?:^|\/)plugin\.json$|^packages\/plugins\/.+\/ability\.json$/i;
const QUALITY_GATES_TEST = "scripts/quality/quality-gates.test.mjs";
const PLUGIN_MANIFESTS_TEST = "scripts/quality/plugin-manifests.test.mjs";
const CLIENT_PROFILE_TEST = "scripts/quality/client-build-profile-workflows.test.mjs";
const DESKTOP_RELEASE_WORKFLOW_TEST = "scripts/quality/desktop-release-workflow.test.mjs";
const DESKTOP_E2E_CONTRACT_TEST = "scripts/quality/desktop-e2e-contract.test.mjs";
const DESKTOP_PACKAGING_SCOPE_TEST = "scripts/quality/desktop-packaging-scope.test.mjs";
const DESKTOP_MAC_PACKAGING_TEST = "scripts/quality/desktop-mac-packaging.test.mjs";
const DESKTOP_WINDOWS_PACKAGING_TEST = "scripts/quality/desktop-windows-packaging.test.mjs";
const DESKTOP_PACKAGED_RESOURCES_TEST = "scripts/quality/desktop-packaged-resources.test.mjs";
const EXPLICIT_LOCKFILE_DEPENDENCY_TESTS = new Map([
	// CLI 编译器和隐式加载的类型依赖没有源码 import，验证每个工作区实际解析到的版本。
	...WORKSPACE_PACKAGES.flatMap(({ key }) =>
		["typescript", "@types/node", "@types/react", "@types/react-dom"].map((name) => [
			`${key}:${name}`,
			["scripts/quality/mise-toolchain.test.mjs"],
		]),
	),
	["ai:canvas", ["scripts/quality/mise-toolchain.test.mjs"]],
	// 这些插件只在根 vite.config.ts 中启用 hostUi，常规源码导入扫描不包含该配置。
	...["image-gen", "media-viewer", "office-viewer", "svg-viewer"].map((preset) => [
		`presets/${preset}:@pi-square-lab/plugin-vite`,
		["packages/plugins/plugin-vite/test/build-shared-react.test.ts"],
	]),
	// remote-desktop 仅在独立 Chromium E2E 脚本中加载 Electron，不属于 Vitest 入口。
	["remote-desktop:electron", [DESKTOP_E2E_CONTRACT_TEST]],
	// WDIO E2E 运行器与 Electron service 在打包 E2E 时由 wdio CLI 动态加载，
	// 不被 apps/desktop 源码静态 import；改由 E2E 依赖/配置契约测试和打包范围守卫覆盖。
	...[
		"@wdio/cli",
		"@wdio/electron-service",
		"@wdio/globals",
		"@wdio/local-runner",
		"@wdio/mocha-framework",
		"@wdio/native-utils",
		"@wdio/spec-reporter",
		"expect-webdriverio",
		"webdriverio",
	].map((dependency) => [`desktop:${dependency}`, [DESKTOP_E2E_CONTRACT_TEST, DESKTOP_PACKAGING_SCOPE_TEST]]),
]);
const REPOSITORY_CONTRACT_TESTS = new Map([
	// Vitest 配置不进入被测源码依赖图；直接验证默认、集成和真实服务三个入口的收集范围。
	["packages/ai/vitest.suites.ts", [QUALITY_GATES_TEST]],
	["packages/ai/scripts/generate-test-image.ts", ["scripts/quality/mise-toolchain.test.mjs"]],
	["packages/ai/test/data/red-circle.png", ["scripts/quality/mise-toolchain.test.mjs"]],
	[".github/workflows/npm-release.yml", ["scripts/release/npm-release.test.mjs", QUALITY_GATES_TEST]],
	["scripts/release/npm-consumer.mjs", ["scripts/release/npm-release.test.mjs"]],
	["scripts/release/npm-scheduler.mjs", ["scripts/release/npm-release.test.mjs"]],
	["scripts/sync-versions.js", ["scripts/release.test.mjs"]],
	[
		"apps/desktop/scripts/packaged-native-dependencies.mjs",
		["apps/desktop/scripts/packaged-jsx-parser.test.ts", "apps/desktop/scripts/verify-packaging-contract.test.mjs"],
	],
	["apps/desktop/scripts/installed-package-root.mjs", ["apps/desktop/scripts/installed-package-root.test.ts"]],
	["apps/desktop/scripts/ensure-workspace-install.mjs", ["apps/desktop/scripts/ensure-workspace-install.test.ts"]],
	["scripts/quality/lockfile-impact.mjs", ["scripts/quality/lockfile-impact.test.mjs", QUALITY_GATES_TEST]],
	// Packaging tests use node:test and are not included in Desktop's source-only Vitest config.
	...[
		"desktop-build-environment.mjs",
		"desktop-build-environment.test.mjs",
		"mac-packaging-contract.mjs",
		"mac-signing-config.mjs",
		"merge-mac-update-metadata.mjs",
		"merge-mac-update-metadata.node-test.mjs",
		"merge-per-arch-update-metadata.mjs",
		"prepare-pack.js",
		"run-electron-builder.js",
		"run-electron-builder.node-test.mjs",
		"verify-mac-adhoc-dmg.mjs",
		"verify-mac-adhoc-dmg.node-test.mjs",
	].map((script) => [`apps/desktop/scripts/${script}`, [DESKTOP_MAC_PACKAGING_TEST]]),
	...[
		"build-inno-installer.mjs",
		"build-inno-installer.node-test.mjs",
		"inno-budget.node-test.mjs",
		"verify-windows-packages.mjs",
		"verify-windows-packages.node-test.mjs",
		"windows-executable-branding.mjs",
		"windows-executable-branding.node-test.mjs",
		"windows-installer-shell.mjs",
		"windows-version-layout.mjs",
		"windows-version-layout.node-test.mjs",
		"windows-coexist.mjs",
		"windows-msi-audit.mjs",
		"windows-sandbox-binaries.json",
		"windows-sandbox-packaging.mjs",
		"windows-sandbox-packaging.test.mjs",
		"windows-sandbox-qa.mjs",
		"windows-sandbox-qa.lock.json",
		"windows-sandbox-artifact.mjs",
		"windows-sandbox-qa.node-test.mjs",
		"run-inno-qa.mjs",
		"verify-inno-qa.mjs",
		"verify-inno-qa.node-test.mjs",
	].map((script) => [`apps/desktop/scripts/${script}`, [DESKTOP_WINDOWS_PACKAGING_TEST]]),
	...[
		"installer.iss",
		"installer.zh-cn.isl",
		"installer/install-path.iss",
		"installer/protocol.iss",
		"installer/shortcuts.iss",
		"installer/upgrade.iss",
		"installer/wizard.iss",
	].map((file) => [`apps/desktop/build/${file}`, [DESKTOP_WINDOWS_PACKAGING_TEST]]),
	...[
		"cli.go",
		"go.sum",
		"migrate_windows.go",
		"migrate_windows_test.go",
		"ui/icon.png",
		"ui/index.html",
		"ui_assets.go",
		"ui_other.go",
		"ui_windows.go",
	].map((name) => [`apps/desktop/native/windows-installer/${name}`, [DESKTOP_WINDOWS_PACKAGING_TEST]]),
	...[
		"after-pack.mjs",
		"build-resource-filters.mjs",
		"build-resource-filters.node-test.mjs",
		"durable-package.mjs",
		"packaged-resource-contract.mjs",
		"packaged-resource-contract.node-test.mjs",
	].map((script) => [`apps/desktop/scripts/${script}`, [DESKTOP_PACKAGED_RESOURCES_TEST]]),
	...[
		"electron-e2e-service-options.mjs",
		"electron-e2e-service-options.node-test.mjs",
		"packaged-e2e-binary.mjs",
		"packaged-e2e-binary.node-test.mjs",
	].map((script) => [`apps/desktop/scripts/${script}`, [DESKTOP_E2E_CONTRACT_TEST]]),
	["apps/desktop/wdio.conf.ts", [DESKTOP_E2E_CONTRACT_TEST, DESKTOP_PACKAGING_SCOPE_TEST]],
	...["verify-packaging-contract.mjs", "verify-packaging-contract.test.mjs"].map((script) => [
		`apps/desktop/scripts/${script}`,
		["apps/desktop/scripts/verify-packaging-contract.test.mjs"],
	]),
	[
		".github/workflows/desktop-packaged.yml",
		[CLIENT_PROFILE_TEST, "scripts/quality/desktop-packaging-scope.test.mjs", DESKTOP_RELEASE_WORKFLOW_TEST],
	],
	[".github/workflows/desktop-release.yml", [DESKTOP_RELEASE_WORKFLOW_TEST]],
	[".github/workflows/desktop-windows-inno-qa.yml", [DESKTOP_RELEASE_WORKFLOW_TEST]],
	[".github/actions/prepare-windows-sandbox/action.yml", [DESKTOP_RELEASE_WORKFLOW_TEST]],
	[".github/workflows/desktop-promote.yml", [DESKTOP_RELEASE_WORKFLOW_TEST]],
	[".github/workflows/desktop-upgrade-e2e.yml", [CLIENT_PROFILE_TEST, DESKTOP_RELEASE_WORKFLOW_TEST]],
	[
		".github/actions/install-pnpm-dependencies/action.yml",
		["scripts/quality/ci-dependency-install.test.mjs", QUALITY_GATES_TEST],
	],
	[".github/workflows/kotlin.yml", [CLIENT_PROFILE_TEST, QUALITY_GATES_TEST]],
	[".github/workflows/mobile-apple.yml", [CLIENT_PROFILE_TEST, QUALITY_GATES_TEST]],
	[".github/workflows/remote-relay.yml", ["scripts/quality/ci-dependency-install.test.mjs", QUALITY_GATES_TEST]],
	["scripts/quality/install-ci-dependencies.mjs", ["scripts/quality/ci-dependency-install.test.mjs"]],
	["mise.toml", ["scripts/quality/mise-toolchain.test.mjs"]],
	["pnpm-workspace.yaml", ["scripts/quality/mise-toolchain.test.mjs", QUALITY_GATES_TEST]],
	["scripts/quality/test-impact-workspaces.mjs", ["scripts/quality/mise-toolchain.test.mjs", QUALITY_GATES_TEST]],
	["packages/capability-sdk/scripts/generate-catalog.ts", [QUALITY_GATES_TEST]],
	["scripts/quality/resolve-client-check-matrix.mjs", [CLIENT_PROFILE_TEST]],
	[
		"scripts/release/client-build-profile.mjs",
		[CLIENT_PROFILE_TEST, DESKTOP_RELEASE_WORKFLOW_TEST, "scripts/release/resolve-desktop-release-config.test.mjs"],
	],
	[
		"scripts/release/desktop-release-targets.mjs",
		[DESKTOP_RELEASE_WORKFLOW_TEST, "scripts/release/resolve-desktop-release-config.test.mjs"],
	],
	[
		"scripts/release/resolve-desktop-release-scope.mjs",
		[DESKTOP_RELEASE_WORKFLOW_TEST, "scripts/release/resolve-desktop-release-scope.test.mjs"],
	],
	// 插件工作台下线（ADR-0173）后重命名的文档静态图与示例外置插件，无独立包级 Vitest 入口，走清单/门禁契约验证。
	["apps/docs-site/public/images/product/plugin-workbench.webp", [QUALITY_GATES_TEST]],
]);

/**
 * Quality tests that import a workspace's `src/**` directly. Those sources resolve
 * their own workspace dependencies through package exports (`dist/**`), so the
 * dependencies must be built first; a clean CI checkout has no `dist`.
 */
const QUALITY_TEST_SOURCE_WORKSPACES = new Map([[PLUGIN_MANIFESTS_TEST, ["plugin-sdk"]]]);

/**
 * Keep narrowly reviewed source-to-test mappings here when Vitest's dependency
 * graph is unavailable or substantially broader than the component contract.
 * Mapped tests must exercise the source through its production contract or public
 * host path. Unmapped sources and public exports retain dependency-based selection.
 */
const MODEL_SELECTOR_VIEW_TEST = "src/renderer/domains/conversation/components/ModelSelectorView.test.tsx";
const TEAM_MODEL_SELECTOR_TEST = "src/renderer/domains/conversation/connectors/team/TeamModelSelector.test.tsx";
const desktopTests = (...tests) => ({ workspaceKey: "desktop", tests });
const coexistProjectTest = "src/main/agent-runtime/coexist-project.test.ts";
const cliBundleTests = { workspaceKey: "cli-host", tests: ["test/node-runtime-bundle.test.ts"] };
const workerSummaryTests = { workspaceKey: "cli-host", tests: ["test/managed-worker-summary.test.ts"] };
const workspaceCommandTests = { workspaceKey: "cli-host", tests: ["test/workspace-command.test.ts"] };
const productCompositionTest = "test/durable-backend/product-composition.test.ts";
const managedModelTests = desktopTests(
	coexistProjectTest,
	"src/main/agent-runtime/durable-consumers.test.ts",
	"src/main/agent-runtime/managed-project.test.ts",
	"src/main/app-debug/provider/managed.test.ts",
	"src/main/knowledge/managed-round.test.ts",
);
const cliDurableTests = { workspaceKey: "cli-host", tests: ["test/durable-runtime-host.contract.test.ts"] };
const standaloneBuildTests = {
	workspaceKey: "cli-host",
	tests: ["test/compile-standalone-entry.test.ts", "test/node-runtime-bundle.test.ts"],
};
const goalTests = {
	workspaceKey: "coding-agent",
	tests: [
		"test/composition/continuation-orchestration.test.ts",
		"test/composition/goal-execution.test.ts",
		"test/features/goal/goal-session-extension.test.ts",
	],
};
const PROJECTS_PANEL_TEST = "src/renderer/domains/project/components/sidebar/projects/panel/ProjectsPanel.test.tsx";
const GIT_SSH_TRANSPORT_TEST = "src/main/ssh/git-ssh-transport.test.ts";
const SSH_PROMPT_BROKER_TEST = "src/main/ssh/ssh-prompt-broker.test.ts";
const SSH_PROMPT_DIALOG_TEST = "src/renderer/shared/components/SshPromptDialog.test.tsx";
const SSH_SETTINGS_TEST = "src/renderer/domains/settings/components/useSshHostsSettingsModel.test.tsx";
const EXPLICIT_SOURCE_TESTS = new Map([
	// 宿主重发器退役：保留独立策略测试，产品只核对原提交。
	...[
		"packages/coding-agent/src/execution/turn/turn-executor.ts",
		"packages/coding-agent/src/execution/turn/turn-retry-controller.ts",
		"packages/coding-agent/src/execution/turn/contracts.ts",
		"packages/coding-agent/src/public-api/runtime/turn.ts",
		"packages/coding-agent/test/runtime-core/turn-executor.test.ts",
	].map((file) => [
		file,
		[
			{ workspaceKey: "runtime-core", tests: ["test/retry/coordinator.test.ts"] },
			{
				workspaceKey: "coding-agent",
				tests: [
					"test/durable-backend/sdk-session.test.ts",
					"test/public-api-subpaths.test.ts",
					"test/rpc/rpc-capabilities.test.ts",
				],
			},
		],
	]),
	// 已退役的目录、文件格式与宿主入口分别由相应的拒绝、授权及恢复流程接替。
	...["apps/cli-host/src/historical-session-host.ts", "apps/cli-host/test/historical-session-migration.test.ts"].map(
		(file) => [
			file,
			{ workspaceKey: "cli-host", tests: ["test/historical-session-import-recovery-contract.test.ts"] },
		],
	),
	[
		"apps/cli-host/src/html-export-runtime.ts",
		{
			workspaceKey: "cli-host",
			tests: ["test/package-command-paths.test.ts", "test/agent-runtime-selection.test.ts"],
		},
	],
	[
		"apps/cli-host/src/rpc/cli-session-format-compatibility.ts",
		{
			workspaceKey: "cli-host",
			tests: ["test/agent-session-incompatibility-policy.test.ts", "test/agent-runtime-selection.test.ts"],
		},
	],
	[
		"apps/cli-host/src/rpc/runtime-host/coding-agent-process-session-host.ts",
		{ workspaceKey: "cli-host", tests: ["test/rpc-session-adapter.test.ts", "test/runtime-host.test.ts"] },
	],
	[
		"apps/cli-host/src/rpc/runtime-host/mcp-supervisor.ts",
		{ workspaceKey: "cli-host", tests: ["test/agent-runtime-initialization-failure.test.ts"] },
	],
	["apps/cli-host/src/startup-migrations.ts", { workspaceKey: "cli-host", tests: ["test/auth-migration.test.ts"] }],
	...[
		"apps/desktop/src/main/agent-teams/team-legacy-session-migration.test.ts",
		"apps/desktop/src/main/agent-teams/team-legacy-session-migration.ts",
		"apps/desktop/src/main/agent-teams/team-session-file-reader.test.ts",
		"apps/desktop/src/main/agent-teams/team-session-file-reader.ts",
		"apps/desktop/src/main/agent-teams/team-session-legacy-source.ts",
		"apps/desktop/src/main/agent-teams/team-session-repository.test.ts",
		"apps/desktop/src/main/agent-teams/team-session-repository.ts",
	].map((file) => [
		file,
		{
			workspaceKey: "desktop",
			tests: [
				"src/main/agent-teams/managed-team-ledger.test.ts",
				"src/main/agent-teams/team-session-service.test.ts",
				"src/main/agent-teams/team-session-concurrency.test.ts",
			],
		},
	]),
	...[
		"apps/desktop/src/main/agent-teams/team-ownership-backfill.test.ts",
		"apps/desktop/src/main/agent-teams/team-ownership-backfill.ts",
	].map((file) => [file, { workspaceKey: "desktop", tests: ["src/main/agent-teams/team-session-ownership.test.ts"] }]),
	...[
		"apps/desktop/src/main/conversations/indexed-window.test.ts",
		"apps/desktop/src/main/conversations/indexed-window.ts",
		"apps/desktop/src/main/conversations/session-history-viewer.test.ts",
		"apps/desktop/src/main/conversations/session-history-viewer.ts",
		"apps/desktop/src/main/conversations/session-summary-cache.test.ts",
		"apps/desktop/src/main/conversations/session-summary-cache.ts",
		"apps/desktop/src/main/conversations/window-attachment.test.ts",
		"apps/desktop/src/main/conversations/window-attachment.ts",
		"apps/desktop/src/main/session-history-worker.test.ts",
		"apps/desktop/src/main/session-history-worker.ts",
		"packages/runtime-desktop/src/historical-session-format.test.ts",
		"packages/runtime-desktop/src/historical-session-format.ts",
		"packages/runtime-desktop/src/historical-session-host.ts",
		"packages/runtime-desktop/src/historical-session-import-backend.test.ts",
		"packages/runtime-desktop/src/historical-session-import-backend.ts",
		"packages/runtime-desktop/src/session-catalog.test.ts",
		"packages/runtime-desktop/src/session-catalog.ts",
	].map((file) => [
		file,
		{
			workspaceKey: "desktop",
			tests: [
				"src/main/agent-runtime/managed-project.test.ts",
				"src/main/conversations/desktop-session-viewer.test.ts",
				"src/main/conversations/session-hydration.test.ts",
			],
		},
	]),
	...[
		"apps/desktop/src/main/conversations/session-search-result-batcher.test.ts",
		"apps/desktop/src/main/conversations/session-search-result-batcher.ts",
		"apps/desktop/src/main/conversations/session-search-service.test.ts",
		"apps/desktop/src/main/conversations/session-search-service.ts",
		"apps/desktop/src/main/conversations/session-search-worker-client.test.ts",
		"apps/desktop/src/main/conversations/session-search-worker-client.ts",
		"apps/desktop/src/main/conversations/session-search-worker-protocol.ts",
		"apps/desktop/src/main/conversations/session-search-worker-runtime.ts",
		"apps/desktop/src/main/conversations/session-search-worker.test.ts",
		"apps/desktop/src/main/session-search-worker.ts",
	].map((file) => [
		file,
		{
			workspaceKey: "desktop",
			tests: [
				"src/main/conversations/desktop-session-search.test.ts",
				"src/main/conversations/session-search-controller.test.ts",
			],
		},
	]),
	...[
		"packages/coding-agent/src/host/coding-agent-sdk-session-catalog.ts",
		"packages/coding-agent/test/fixtures/managed-sdk.ts",
	].map((file) => [
		file,
		{
			workspaceKey: "coding-agent",
			tests: [
				"test/durable-backend/sdk-session.test.ts",
				"test/sdk/coding-agent-host.test.ts",
				"test/sdk/coding-agent-sdk-session-integration.test.ts",
			],
		},
	]),
	...[
		"packages/coding-agent/src/public-api/historical-sessions.ts",
		"packages/coding-agent/src/sessions/legacy/catalog.ts",
		"packages/coding-agent/src/sessions/legacy/document.ts",
		"packages/coding-agent/src/sessions/legacy/entry-normalizer.ts",
		"packages/coding-agent/src/sessions/legacy/header-reader.ts",
		"packages/coding-agent/src/sessions/legacy/history-reader.ts",
		"packages/coding-agent/src/sessions/legacy/host-contracts.ts",
		"packages/coding-agent/src/sessions/legacy/index.ts",
		"packages/coding-agent/src/sessions/legacy/migration.ts",
		"packages/coding-agent/test/runtime-core/legacy-session-format.test.ts",
		"packages/coding-agent/test/runtime-core/legacy-session-import-normalizer.test.ts",
		"packages/runtime-core/src/kernel/runtime-message-context.ts",
		"packages/runtime-core/test/kernel/runtime-message-context.test.ts",
	].map((file) => [
		file,
		{
			workspaceKey: "coding-agent",
			tests: ["test/runtime-core/product-document-projection.test.ts", "test/public-api-subpaths.test.ts"],
		},
	]),
	...[
		"packages/coding-agent/src/sessions/setup/session-setup-seed-initializer.ts",
		"packages/coding-agent/src/sessions/setup/session-setup-writer.ts",
		"packages/coding-agent/test/sessions/session-setup-seed-initializer.test.ts",
	].map((file) => [
		file,
		{
			workspaceKey: "coding-agent",
			tests: [
				"test/runtime-core/extension-command-actions-adapter.test.ts",
				"test/runtime-core/active-session-transition-host.test.ts",
				"test/durable-backend/sdk-session.test.ts",
			],
		},
	]),
	...[
		"packages/runtime-core/src/kernel/model-call-diagnostics.ts",
		"packages/runtime-core/src/kernel/streaming-tool-args.ts",
		"packages/runtime-core/test/kernel/model-call-diagnostics.test.ts",
		"packages/runtime-core/test/kernel/streaming-tool-args.test.ts",
	].map((file) => [
		file,
		{ workspaceKey: "runtime-pi-durable", tests: ["test/session.test.ts", "test/product.test.ts"] },
	]),
	...[
		"packages/runtime-node/src/conversation/conversation-file-codec.ts",
		"packages/runtime-node/src/conversation/conversation-file-path.ts",
		"packages/runtime-node/src/conversation/file-conversation-session-services.ts",
		"packages/runtime-node/src/conversation/index.ts",
		"packages/runtime-node/src/conversation/indexed-history-cache.ts",
		"packages/runtime-node/src/conversation/indexed-history-model.ts",
		"packages/runtime-node/src/conversation/indexed-history.ts",
		"packages/runtime-node/src/conversation/legacy-session-document-reader.ts",
		"packages/runtime-node/src/conversation/legacy-session-import-analyzer.ts",
		"packages/runtime-node/src/conversation/legacy-session-migration.ts",
		"packages/runtime-node/src/conversation/legacy.ts",
		"packages/runtime-node/src/conversation/parsed-conversation-file-cache.ts",
		"packages/runtime-node/src/conversation/session-summary-cache.ts",
		"packages/runtime-node/src/host/legacy-session-host.ts",
		"packages/runtime-node/test/conversation/context-records.test.ts",
		"packages/runtime-node/test/conversation/conversation-file-codec.test.ts",
		"packages/runtime-node/test/conversation/conversation-file-path.test.ts",
		"packages/runtime-node/test/conversation/file-conversation-session-services.test.ts",
		"packages/runtime-node/test/conversation/indexed-history.test.ts",
		"packages/runtime-node/test/conversation/legacy-session-document-reader.test.ts",
		"packages/runtime-node/test/conversation/legacy-session-migration.test.ts",
		"packages/runtime-node/test/conversation/turn-failed-document-entry.test.ts",
		"packages/runtime-node/src/durable-catalog/history-page.ts",
	].map((file) => [
		file,
		{
			workspaceKey: "runtime-node",
			tests: ["test/durable-catalog.test.ts", "test/root-entry.test.ts", "src/durable-session/view.test.ts"],
		},
	]),
	...[
		"packages/runtime-node/src/conversation/conversation-file-lock.ts",
		"packages/runtime-node/src/conversation/conversation-file-publisher.ts",
		"packages/runtime-node/src/conversation/conversation-ownership-lease.ts",
		"packages/runtime-node/src/conversation/conversation-persistence.ts",
		"packages/runtime-node/src/conversation/conversation-seed-publisher.ts",
		"packages/runtime-node/src/conversation/file-conversation-repository.ts",
		"packages/runtime-node/src/conversation/in-memory-conversation-repository.ts",
		"packages/runtime-node/test/conversation/compaction-persistence.test.ts",
		"packages/runtime-node/test/conversation/conversation-file-publisher.test.ts",
		"packages/runtime-node/test/conversation/conversation-ownership-lease.test.ts",
		"packages/runtime-node/test/conversation/conversation-persistence.test.ts",
		"packages/runtime-node/test/conversation/conversation-seed-integrity.test.ts",
		"packages/runtime-node/test/conversation/conversation-seed-publisher.test.ts",
		"packages/runtime-node/test/conversation/custom-entry-persistence.test.ts",
		"packages/runtime-node/test/conversation/file-conversation-repository-cache.test.ts",
		"packages/runtime-node/test/conversation/file-conversation-repository.test.ts",
		"packages/runtime-node/test/conversation/in-memory-conversation-repository.test.ts",
	].map((file) => [
		file,
		[
			{
				workspaceKey: "runtime-node",
				tests: ["test/durable-catalog.test.ts", "test/root-entry.test.ts", "src/durable-session/view.test.ts"],
			},
			{ workspaceKey: "runtime-pi-durable", tests: ["test/offline.test.ts", "test/directory.test.ts"] },
		],
	]),
	...[
		"packages/runtime-storage/src/conversation/contracts.ts",
		"packages/runtime-storage/src/conversation/legacy-session-document.ts",
		"packages/runtime-storage/src/conversation/legacy-session-import-analyzer.ts",
		"packages/runtime-storage/test/conversation/legacy-session-import-analyzer.test.ts",
	].map((file) => [
		file,
		{
			workspaceKey: "runtime-storage",
			tests: ["test/root-entry.test.ts", "test/conversation/message-command-schema.test.ts"],
		},
	]),
	[
		"packages/coding-agent/test/fixtures/conversation-persistence.ts",
		{
			workspaceKey: "coding-agent",
			tests: [
				"test/composition/runtime-agent-execution.test.ts",
				"test/durable-runtime/runtime-host.test.ts",
				"test/durable-runtime/host-read.test.ts",
				"test/durable-runtime/host-write.test.ts",
				"test/durable-backend/runtime-host.test.ts",
			],
		},
	],
	[
		"apps/cli-host/test/fixtures/runtime-composition.ts",
		{
			workspaceKey: "cli-host",
			tests: [
				"test/runtime-composition-contract.test.ts",
				"test/runtime-host-capabilities-contract.test.ts",
				"test/plugin-mcp-session-contract.test.ts",
				"test/ecosystem-hook-runtime-contract.test.ts",
			],
		},
	],
	[
		"packages/coding-agent/test/durable-runtime/baseline-session.ts",
		{
			workspaceKey: "coding-agent",
			tests: [
				"test/durable-runtime/runtime-host.test.ts",
				"test/durable-runtime/host-command.test.ts",
				"test/durable-runtime/host-child.test.ts",
				"test/durable-runtime/host-read.test.ts",
				"test/durable-runtime/host-write.test.ts",
			],
		},
	],
	[
		"packages/coding-agent/test/durable-runtime/runtime-host-contract.ts",
		{ workspaceKey: "coding-agent", tests: ["test/durable-runtime/runtime-host.test.ts"] },
	],
	[
		"apps/desktop/src/main/agent-runtime/managed-directory-reader.ts",
		{
			workspaceKey: "desktop",
			tests: [
				"src/main/agent-runtime/coexist-project.test.ts",
				"src/main/agent-runtime/managed-project.test.ts",
				"src/main/knowledge/managed-round.test.ts",
			],
		},
	],
	// S7：删除路径没有依赖图；按原行为选择唯一的受管会话、产品或真实宿主回归。
	...[
		"apps/desktop/src/main/agent-runtime/model-call-frame-contract.test.ts",
		"apps/desktop/src/main/agent-runtime/runtime-host-capabilities.test.ts",
		"apps/desktop/src/main/agent-runtime/session-model-restore.test.ts",
		"apps/desktop/src/main/agent-runtime/session-startup-performance.test.ts",
		"apps/desktop/src/main/app-debug/conversation/cli-runtime-canary.test.ts",
		"packages/runtime-desktop/src/backend-pool.test.ts",
		"packages/runtime-desktop/src/backend-pool.ts",
	].map((file) => [
		file,
		{
			workspaceKey: "desktop",
			tests: [
				"src/main/agent-runtime/runtime-host-contract.test.ts",
				"src/main/agent-runtime/coexist-project.test.ts",
			],
		},
	]),
	...[
		"packages/coding-agent/src/composition/contracts/runtime-host.ts",
		"packages/coding-agent/test/durable-baseline/legacy-sample.test.ts",
		"packages/coding-agent/test/durable-baseline/legacy-sample.ts",
		"packages/coding-agent/test/fixtures/comparison-composition.ts",
		"packages/runtime-core/src/runtime-host/composed-runtime-factory.ts",
		"packages/runtime-core/src/runtime-host/runtime-agent-session-backend.ts",
		"packages/runtime-core/test/runtime-host/composed-runtime-factory.test.ts",
		"packages/runtime-core/test/runtime-host/runtime-agent-session-backend.test.ts",
	].map((file) => [
		file,
		{
			workspaceKey: "coding-agent",
			tests: [
				"test/durable-backend/product-composition.test.ts",
				"test/composition/runtime-agent-execution.test.ts",
			],
		},
	]),
	...["packages/coding-agent/src/composition/knowledge-processing-session.ts"].map((file) => [
		file,
		{
			workspaceKey: "coding-agent",
			tests: ["test/knowledge-processing-session.test.ts", "test/knowledge-processing-batches.test.ts"],
		},
	]),
	...[
		"packages/coding-agent/src/composition/runtime-host-retry.ts",
		"packages/coding-agent/src/host/runtime-host/session-retry.ts",
		"packages/coding-agent/test/runtime-core/runtime-host-retry-policy.test.ts",
		"packages/coding-agent/test/runtime-core/runtime-host-session-error.test.ts",
		"packages/coding-agent/test/runtime-core/session-retry-events.test.ts",
		"packages/runtime-core/src/runtime-host/session-retry.ts",
		"packages/runtime-core/test/runtime-host/session-retry-events.test.ts",
		"packages/runtime-core/test/runtime-host/session-retry-stuck-running.test.ts",
	].map((file) => [
		file,
		{ workspaceKey: "runtime-pi-durable", tests: ["test/session.test.ts", "test/queue-recovery.test.ts"] },
	]),
	...[
		"packages/coding-agent/src/composition/subagent/child-composition-policy.ts",
		"packages/coding-agent/src/composition/subagent/child-handle.ts",
		"packages/coding-agent/src/composition/subagent/local-id.ts",
		"packages/coding-agent/src/composition/subagent/managed-dispatch.ts",
		"packages/coding-agent/src/composition/subagent/managed-task-context.ts",
		"packages/coding-agent/src/composition/subagent/master-tool.ts",
		"packages/coding-agent/src/composition/subagent/runtime.ts",
		"packages/coding-agent/src/composition/subagent/session-assembly.ts",
		"packages/coding-agent/src/composition/subagent/state-persistence.ts",
		"packages/coding-agent/src/composition/subagent/subagent-session-extension.ts",
		"packages/coding-agent/src/composition/subagent/tool-registrations.ts",
		"packages/coding-agent/test/runtime-core/child-composition-policy.test.ts",
		"packages/coding-agent/test/runtime-core/subagent-child-handle.test.ts",
		"packages/coding-agent/test/runtime-core/subagent-master.test.ts",
		"packages/coding-agent/test/runtime-core/subagent-session-assembly.test.ts",
		"packages/coding-agent/test/runtime-core/subagent-session-extension.test.ts",
		"packages/coding-agent/test/runtime-core/subagent-state-persistence.test.ts",
	].map((file) => [
		file,
		{
			workspaceKey: "coding-agent",
			tests: ["test/durable-runtime/host-child.test.ts", "test/durable-backend/processes.test.ts"],
		},
	]),
	...[
		"packages/coding-agent/src/host/coding-agent-sdk-extension-transition-adapter.ts",
		"packages/coding-agent/src/host/sdk-session/initial-model.ts",
		"packages/coding-agent/src/host/sdk-session/node-session-host.ts",
		"packages/coding-agent/src/host/sdk-session/node-session-identity-runtime.ts",
		"packages/coding-agent/src/host/sdk-session/node-session-storage.ts",
		"packages/coding-agent/src/host/sdk-session/resource-runtime.ts",
		"packages/coding-agent/src/host/sdk-session/session-capability-hosts.ts",
		"packages/coding-agent/src/host/sdk-session/session-host.ts",
		"packages/coding-agent/src/public-api/sdk/sdk-host-contract.ts",
		"packages/coding-agent/test/sdk/coding-agent-sdk-host-adapter.test.ts",
		"packages/coding-agent/test/sdk/public-sdk-entry.test.ts",
	].map((file) => [
		file,
		{
			workspaceKey: "coding-agent",
			tests: ["test/durable-backend/sdk-session.test.ts", "test/sdk/coding-agent-sdk-session-integration.test.ts"],
		},
	]),
	...[
		"packages/coding-agent/test/runtime-core/runtime-tracing.test.ts",
		"packages/runtime-core/src/kernel/agent-engine-telemetry.ts",
		"packages/runtime-core/test/kernel/agent-engine-telemetry.test.ts",
	].map((file) => [
		file,
		{
			workspaceKey: "desktop",
			tests: [
				"src/main/agent-observability/agent-observability-contract.test.ts",
				"src/main/agent-runtime/runtime-host-contract.test.ts",
			],
		},
	]),
	...[
		"packages/runtime-core/src/kernel/agent-core-turn-engine-options.ts",
		"packages/runtime-core/src/kernel/agent-core-turn-engine.ts",
		"packages/runtime-core/src/kernel/agent-event-delivery-barrier.ts",
		"packages/runtime-core/src/kernel/agent-session.ts",
		"packages/runtime-core/src/kernel/stateless-agent-core-turn-engine.ts",
		"packages/runtime-core/src/kernel/turn-pipeline.ts",
		"packages/runtime-core/src/runtime-host/kernel-runtime-session-backend.ts",
		"packages/runtime-core/test/kernel/agent-core-turn-engine.test.ts",
		"packages/runtime-core/test/kernel/stateless-agent-core-turn-engine.test.ts",
		"packages/runtime-core/test/kernel/turn-pipeline.test.ts",
		"packages/runtime-core/test/runtime-host/kernel-runtime-session-backend.test.ts",
	].map((file) => [
		file,
		{ workspaceKey: "runtime-pi-durable", tests: ["test/session.test.ts", "test/product.test.ts"] },
	]),
	...[
		"packages/runtime-core/src/kernel/context-compaction-committer.ts",
		"packages/runtime-core/src/runtime-host/runtime-session-context-controller.ts",
		"packages/runtime-core/src/runtime-host/session-context-state-projection.test.ts",
		"packages/runtime-core/src/runtime-host/session-context-state-projection.ts",
	].map((file) => [
		file,
		{ workspaceKey: "runtime-pi-durable", tests: ["test/context-summary.test.ts", "test/product.test.ts"] },
	]),
	...[
		"packages/runtime-core/src/kernel/conversation-recovery.ts",
		"packages/runtime-core/test/kernel/conversation-recovery.test.ts",
		"packages/runtime-node/test/conversation/turn-recovery.test.ts",
	].map((file) => [
		file,
		{ workspaceKey: "runtime-pi-durable", tests: ["test/recovery/recovery.test.ts", "test/queue-recovery.test.ts"] },
	]),
	...[
		"packages/runtime-core/src/kernel/session-input-queue.ts",
		"packages/runtime-core/src/runtime-host/runtime-host-queue-sidecar.ts",
		"packages/runtime-core/test/kernel/session-input-queue-management.test.ts",
		"packages/runtime-core/test/kernel/session-input-queue.test.ts",
		"packages/runtime-core/test/runtime-host/runtime-host-queue-sidecar.test.ts",
	].map((file) => [
		file,
		{
			workspaceKey: "runtime-pi-durable",
			tests: ["test/queue-recovery.test.ts", "test/product.test.ts", "test/hardening.test.ts"],
		},
	]),
	...[
		"packages/runtime-core/src/runtime-host/conversation-document-mutation-coordinator.ts",
		"packages/runtime-core/test/runtime-host/conversation-document-mutation-coordinator.test.ts",
	].map((file) => [
		file,
		{ workspaceKey: "runtime-pi-durable", tests: ["test/history-tree.test.ts", "test/fork/fork.test.ts"] },
	]),
	...[
		"packages/runtime-core/src/runtime-host/kernel-session-events.test.ts",
		"packages/runtime-core/src/runtime-host/kernel-session-events.ts",
		"packages/runtime-core/test/runtime-host/kernel-session-events.test.ts",
		"packages/runtime-node/test/conversation/runtime-session-projection.test.ts",
	].map((file) => [
		file,
		{
			workspaceKey: "runtime-pi-durable",
			tests: ["test/session.test.ts", "test/metadata.test.ts", "test/product.test.ts"],
		},
	]),
	...[
		"packages/runtime-core/test/kernel/agent-session-async-continuation.test.ts",
		"packages/runtime-node/test/conversation/conversation-continuation.test.ts",
		"packages/runtime-node/test/conversation/turn-continuation-pipeline.test.ts",
	].map((file) => [
		file,
		{
			workspaceKey: "runtime-pi-durable",
			tests: ["test/context-delivery.test.ts", "src/children/backend.test.ts", "test/product.test.ts"],
		},
	]),
	...["packages/runtime-core/test/kernel/turn-model-binding.test.ts"].map((file) => [
		file,
		{ workspaceKey: "runtime-pi-durable", tests: ["test/hardening.test.ts", "test/product.test.ts"] },
	]),
	[
		"packages/runtime-core/src/kernel/session-context-buffer.ts",
		[
			{ workspaceKey: "runtime-core", tests: ["test/kernel/default-capabilities.test.ts"] },
			{ workspaceKey: "runtime-pi-durable", tests: ["test/context-delivery.test.ts", "test/product.test.ts"] },
		],
	],
	[
		"packages/runtime-core/src/runtime-host/runtime-resources.ts",
		{ workspaceKey: "coding-agent", tests: [productCompositionTest] },
	],
	[
		"packages/runtime-core/src/runtime-host/session-ports.ts",
		[
			{ workspaceKey: "runtime-core", tests: ["test/runtime-host/execution-mode-turn-boundary.test.ts"] },
			{ workspaceKey: "runtime-pi-durable", tests: ["test/product.test.ts"] },
		],
	],
	[
		"apps/desktop/src/main/agent-runtime/managed-project.fixture.ts",
		desktopTests(
			"src/main/agent-runtime/managed-project.test.ts",
			"src/main/agent-runtime/runtime-host-contract.test.ts",
		),
	],
	...[
		"02-custom-model",
		"03-custom-prompt",
		"04-skills",
		"06-extensions",
		"07-context-files",
		"08-prompt-templates",
		"09-api-keys-and-oauth",
		"10-settings",
	].map((name) => [
		`packages/coding-agent/examples/sdk/${name}.ts`,
		{
			workspaceKey: "coding-agent",
			tests: ["test/sdk/sdk-example-retirement-gate.test.ts", "test/durable-backend/sdk-session.test.ts"],
		},
	]),
	...["processing-session-factory.ts", "processing-session-factory.test.ts"].map((name) => [
		`apps/desktop/src/main/knowledge/${name}`,
		desktopTests(
			"src/main/knowledge/managed-round.test.ts",
			"src/main/knowledge/poller.test.ts",
			"src/main/agent-runtime/composition-boundary.test.ts",
		),
	]),
	// 分离时移除迁移入口，改名后的测试仍须覆盖原路径的删除。
	...["session-handoff.ts", "session-handoff.test.ts"].map((name) => [
		`apps/desktop/src/main/conversations/${name}`,
		desktopTests("src/main/ipc/session.test.ts", "src/main/conversations/desktop-conversation-service.test.ts"),
	]),
	...["useSessionHandoff.tsx", "useSessionHandoff.test.tsx"].map((name) => [
		`apps/desktop/src/renderer/domains/conversation/hooks/${name}`,
		desktopTests(
			"src/preload/apis/session.test.ts",
			"src/renderer/domains/conversation/hooks/useSessionManager.session-switch.test.ts",
		),
	]),
	...["cold-migration-runner.ts", "legacy-userdata-migration.ts", "legacy-userdata-migration.test.ts"].map((file) => [
		`apps/desktop/src/main/bootstrap/${file}`,
		desktopTests("src/main/entry.test.ts", "src/main/ipc/storage.test.ts"),
	]),
	[
		"apps/desktop/src/main/storage/portable-data-migrator.ts",
		desktopTests("src/main/storage/home-migration-service.test.ts", "src/main/storage/portable-persistence.test.ts"),
	],
	...[
		"apps/desktop/src/main/im-host/migration.ts",
		"apps/desktop/src/renderer/domains/settings/components/ImLegacyImportBanner.tsx",
	].map((file) => [
		file,
		desktopTests(
			"src/renderer/domains/settings/components/useImBridgeSettingsModel.test.tsx",
			"src/preload/index.test.ts",
		),
	]),
	...[
		"apps/desktop/build/icon.icon/Assets/tengen.png",
		"apps/desktop/src/renderer/shared/assets/tengen-avatar.webp",
		"apps/docs-site/public/images/tengen-app-icon.webp",
	].map((file) => [file, desktopTests("src/shared/app-identity.test.ts")]),
	...[
		"packages/coding-agent/test/tengen-credentials.test.ts",
		"packages/runtime-node/src/mcp/auth/tengen-credentials.ts",
	].map((file) => [file, { workspaceKey: "coding-agent", tests: ["test/pi-square-credentials.test.ts"] }]),
	...[
		"packages/runtime-node/src/coding/host/tengen-desktop-command-port.ts",
		"packages/runtime-node/test/coding-suite/tengen-desktop-command-port.test.ts",
	].map((file) => [
		file,
		{ workspaceKey: "runtime-node", tests: ["test/coding-suite/pi-square-desktop-command-port.test.ts"] },
	]),
	...["TengenKbd.tsx", "TengenKbd.test.tsx"].map((name) => [
		`packages/theme-ui/src/shared/${name}`,
		{ workspaceKey: "theme-ui", tests: ["src/shared/PiSquareKbd.test.tsx"] },
	]),
	...[
		"custom-provider-anthropic/index.ts",
		"custom-provider-gitlab-duo/index.ts",
		"custom-provider-gitlab-duo/test.ts",
		"custom-provider-qwen-cli/index.ts",
		"with-deps/index.ts",
	].map((name) => [
		`packages/coding-agent/examples/extensions/${name}`,
		{ workspaceKey: "coding-agent", tests: ["test/examples/extension-identity.test.ts"] },
	]),
	// Worker 通过 fork 加载；test/ 内的装配夹具会被归类为直接测试，本身没有可执行用例。
	[
		"packages/runtime-node/test/support/durable-lease-child.ts",
		{ workspaceKey: "runtime-node", tests: ["test/durable-lease.test.ts", "test/durable-pool.test.ts"] },
	],
	[
		"packages/runtime-node/test/support/durable-child.ts",
		{ workspaceKey: "runtime-node", tests: ["test/durable-supervisor.test.ts"] },
	],
	[
		"packages/coding-agent/test/durable-backend/process-entry.ts",
		[
			{ workspaceKey: "coding-agent", tests: ["test/durable-backend/processes.test.ts"] },
			cliDurableTests,
			desktopTests("src/main/agent-runtime/durable-project.test.ts"),
		],
	],
	[
		"packages/coding-agent/test/durable-backend/process-sample.ts",
		{ workspaceKey: "coding-agent", tests: ["test/durable-backend/processes.test.ts"] },
	],
	...["durable-host", "durable-worker", "durable-probe", "scope"].map((name) => [
		`apps/cli-host/src/durable/${name}.ts`,
		{
			workspaceKey: "cli-host",
			tests: ["test/installed-artifact-runtime.test.ts", "test/node-runtime-bundle.test.ts"],
		},
	]),
	// prepareCommand 的目录和许可边界只在类型中声明，宿主合同通过公开命令入口验证。
	[
		"packages/coding-agent/src/composition/contracts/session-execution-environment.ts",
		{ workspaceKey: "coding-agent", tests: ["test/durable-runtime/host-command.test.ts"] },
	],
	// RPC 就绪合同同时约束启动参数拒绝和 Worker 资源归属。
	[
		"apps/cli-host/src/rpc/runtime-host/runtime-host-contract.ts",
		{
			workspaceKey: "cli-host",
			tests: ["test/agent-session-incompatibility-policy.test.ts", "test/durable-runtime-host.contract.test.ts"],
		},
	],
	// text-host/text-worker 是共用 managed 源文件的编译别名，Vitest 无法从动态入口追溯 CLI 联测。
	[
		"apps/cli-host/src/durable/durable-directory.ts",
		[managedModelTests, desktopTests("src/main/agent-teams/managed-team-ledger.test.ts")],
	],
	[
		"apps/cli-host/src/durable/ledger.ts",
		[cliBundleTests, desktopTests("src/main/agent-teams/managed-team-ledger.test.ts")],
	],
	[
		"apps/cli-host/src/durable/project-tool-surface.ts",
		[
			cliBundleTests,
			{ workspaceKey: "cli-host", tests: ["test/project-tool-surface.test.ts"] },
			desktopTests(coexistProjectTest, "src/main/plugins/durable-plugin-runtime.test.ts"),
		],
	],
	...["project-family", "project-forks", "workspace-edits", "managed-dynamic"].map((name) => [
		`apps/cli-host/src/durable/${name}.ts`,
		[cliBundleTests, desktopTests(coexistProjectTest)],
	]),
	...["workspace-command", "workspace-background"].map((name) => [
		`apps/cli-host/src/durable/${name}.ts`,
		[cliBundleTests, workspaceCommandTests, desktopTests(coexistProjectTest)],
	]),
	// 普通项目的 Worker 在独立制品中加载；Pi 产品装配的直接调用方也都在其他包。
	...["project-worker", "workspace-tools", "managed-summary"].map((name) => [
		`apps/cli-host/src/durable/${name}.ts`,
		[
			cliBundleTests,
			workerSummaryTests,
			...(name === "workspace-tools" ? [workspaceCommandTests] : []),
			desktopTests(coexistProjectTest),
		],
	]),
	[
		"packages/runtime-pi-durable/src/product-runtime.ts",
		[
			workerSummaryTests,
			{ workspaceKey: "coding-agent", tests: [productCompositionTest] },
			desktopTests(coexistProjectTest),
		],
	],
	...[
		"text-binding",
		"managed-scope",
		"managed-host",
		"managed-worker",
		"managed-read",
		"managed-files",
		"managed-turn",
		"managed-submit-hook",
		"managed-file-hooks",
		"knowledge-plan",
		"managed-knowledge",
		"managed-mcp",
		"managed-im",
		"managed-content",
		"mcp-binding",
	].map((name) => [
		`apps/cli-host/src/durable/${name}.ts`,
		[
			cliBundleTests,
			cliDurableTests,
			...(["managed-worker", "text-binding"].includes(name) ? [workerSummaryTests] : []),
			...(["managed-files", "text-binding"].includes(name) ? [workspaceCommandTests] : []),
			...(name === "managed-content"
				? [{ workspaceKey: "desktop", tests: ["src/main/plugins/durable-plugin-runtime.test.ts"] }]
				: []),
			...(["managed-submit-hook", "managed-turn", "text-binding"].includes(name)
				? [{ workspaceKey: "cli-host", tests: ["test/managed-submit-hook.contract.test.ts"] }]
				: []),
			managedModelTests,
		],
	]),
	[
		"packages/coding-agent/test/durable-backend/page-process.ts",
		desktopTests("src/main/plugins/durable-plugin-runtime.test.ts"),
	],
	...["operation-host", "operation-worker", "operation-product"].map((name) => [
		`packages/coding-agent/test/durable-backend/${name}.ts`,
		[
			{ workspaceKey: "coding-agent", tests: ["test/durable-backend/operation.test.ts"] },
			desktopTests("src/main/plugins/durable-plugin-runtime.test.ts"),
		],
	]),
	...["isolated-host", "product-turn"].map((name) => [
		`packages/coding-agent/test/durable-backend/${name}.ts`,
		{
			workspaceKey: "coding-agent",
			tests: [
				"test/durable-backend/effect-recovery.test.ts",
				"test/durable-backend/product-turn.test.ts",
				...(name === "isolated-host"
					? [
							"test/durable-backend/durable-sample.test.ts",
							"test/durable-backend/runtime-host.test.ts",
							productCompositionTest,
						]
					: []),
			],
		},
	]),
	[
		"packages/runtime-pi-durable/test/queue-fixture.ts",
		{
			workspaceKey: "runtime-pi-durable",
			tests: [
				"test/context-summary.test.ts",
				"test/directory.test.ts",
				"test/history-tree.test.ts",
				"test/metadata.test.ts",
				"test/offline.test.ts",
				"test/queue-recovery.test.ts",
				"test/scratch-recovery.test.ts",
			],
		},
	],
	[
		"packages/runtime-pi-durable/src/children/recovery-worker.ts",
		{ workspaceKey: "runtime-pi-durable", tests: ["src/children/backend.test.ts"] },
	],
	// HTTP/3 迁到通用设置；局域网模型直连和取消由 Node 的生产传输验证。
	...["main/network/model-http3.ts", "main/network/model-http3.test.ts", "shared/model-http3.ts"].map((file) => [
		`apps/desktop/src/${file}`,
		desktopTests(
			"src/main/network/chromium-http3.test.ts",
			"src/main/ipc/settings.test.ts",
			"src/main/entry.test.ts",
		),
	]),
	...[
		"ModelNetworkSettingsSection.tsx",
		"ModelNetworkSettingsSection.test.tsx",
		"useModelNetworkSettingsModel.ts",
	].map((file) => [
		`apps/desktop/src/renderer/domains/settings/components/${file}`,
		desktopTests(
			"src/renderer/domains/settings/components/ChromiumNetworkSettingsSection.test.tsx",
			"src/renderer/domains/settings/components/GeneralSettings.test.tsx",
			"src/renderer/domains/settings/components/ModelsSettingsView.test.tsx",
		),
	]),
	...["fetch-diagnostics-policy.ts", "fetch-diagnostics-policy.test.ts"].map((file) => [
		`apps/desktop/src/main/${file}`,
		{ workspaceKey: "runtime-node", tests: ["test/model-network.test.ts"] },
	]),
	// UI 验证入口通过子进程启动，Vitest 无法从宿主合同反查到这些脚本。
	["apps/desktop/scripts/ui-verification.mjs", desktopTests("scripts/ui-verification-profile.test.ts")],
	[
		"apps/desktop/scripts/runtime-canary-runner.ts",
		desktopTests(
			"src/main/app-debug/runtime-canary/provider.test.ts",
			"src/main/app-debug/runtime-canary/runner.test.ts",
			"src/preload/runtime-canary-knowledge.test.ts",
		),
	],
	["apps/desktop/vite.main.config.ts", desktopTests("scripts/main-esm-build.test.ts")],
	...["build-presets.d.mts", "build-presets.mjs", "build-themes.mjs", "run-open-source-build.mjs"].map((file) => [
		`apps/desktop/scripts/${file}`,
		desktopTests("scripts/build-presets.test.ts"),
	]),
	["packages/plugins/plugin-cli/vite.config.ts", { workspaceKey: "plugin-cli", tests: ["test/build-entry.test.ts"] }],
	// 协议适配器迁入 runtime-node，Desktop 的集成测试仍覆盖模型绑定、协议请求和产物写入。
	...[
		"image-protocol-types.ts",
		"image-provider-http.ts",
		"protocols/google-gemini-adapter.ts",
		"protocols/openai-images-adapter.ts",
		"protocols/openai-responses-adapter.ts",
	].map((source) => [
		`apps/desktop/src/main/media-generation/${source}`,
		desktopTests("src/main/media-generation/image-protocols.test.ts"),
	]),
	["apps/desktop/src/main/codemode-worker.ts", desktopTests("src/main/codemode-worker.test.ts")],
	["packages/coding-agent/src/public-api/codemode.ts", desktopTests("src/main/agent-runtime/codemode-assets.test.ts")],
	[
		"packages/theme-ui/src/settings/CodemodeSettingsSectionView.tsx",
		desktopTests("src/renderer/domains/settings/components/ExperimentalSettings.test.tsx"),
	],
	[
		"packages/theme-ui/src/settings/EnvironmentShellRowView.tsx",
		desktopTests("src/renderer/domains/settings/components/EnvironmentSettings.test.tsx"),
	],
	[
		"packages/theme-ui/src/shared/ExperimentalBadge.tsx",
		desktopTests("src/renderer/domains/conversation/components/blocks/ToolCallBlock.codemode.test.tsx"),
	],
	["apps/desktop/src/main/png-encode-worker.ts", desktopTests("src/main/plugins/png-encode-worker.test.ts")],
	[
		"packages/plugins/plugin-sdk/src/capture.ts",
		desktopTests("src/main/plugins/offscreen-capture-pixel-ratio.test.ts"),
	],
	// The native launcher and its JS entry are spawned by the integration test, not imported by Vitest.
	...["main.go", "run_unix.go", "run_windows.go", "go.mod", "client.cjs", "testdata/fake-ssh/main.go"].map(
		(source) => [`apps/desktop/native/git-ssh/${source}`, desktopTests(GIT_SSH_TRANSPORT_TEST)],
	),
	["apps/desktop/scripts/build-git-ssh.mjs", desktopTests(GIT_SSH_TRANSPORT_TEST)],
	[
		"apps/desktop/src/preload/api-types/ssh.ts",
		desktopTests(SSH_PROMPT_DIALOG_TEST, SSH_SETTINGS_TEST, "src/main/ipc/ssh.test.ts"),
	],
	["apps/desktop/src/preload/apis/ssh.ts", desktopTests("src/main/ipc/ssh.test.ts")],
	[
		"apps/desktop/src/shared/ssh-prompt-ipc.ts",
		desktopTests(SSH_PROMPT_BROKER_TEST, SSH_PROMPT_DIALOG_TEST, "src/main/ipc/ssh.test.ts"),
	],
	[
		"apps/desktop/src/main/ipc/plugin-execution.ts",
		desktopTests("src/main/plugins/plugin-command-permissions.test.ts"),
	],
	// Executed through Vite in a subprocess; the old build-time download is replaced by this offline build.
	...[
		"vite.ocr-runner.config.ts",
		"src/renderer-ocr/main.ts",
		"src/renderer-ocr/index.html",
		"src/preload/ocr.ts",
		"scripts/fetch-ocr-models.js",
		"scripts/build-dev-processes.mjs",
	].map((source) => [`apps/desktop/${source}`, desktopTests("src/main/ocr/ocr-runner-build.test.ts")]),
	[
		"apps/desktop/src/main/speech-input/model-installer.ts",
		desktopTests("src/main/speech-input/model-manager.test.ts", "src/main/asset-packs/pack-installer.test.ts"),
	],
	[
		"apps/desktop/src/preload/api-types/ocr-engine.ts",
		desktopTests(
			"src/main/ipc/ocr-engine.test.ts",
			"src/renderer/domains/settings/components/OcrEngineSettings.test.tsx",
		),
	],
	// 模拟服务由测试子进程启动，不会出现在 Vitest 的静态依赖图中。
	[
		"packages/remote-control/scripts/fake-relay-server.ts",
		{ workspaceKey: "remote-control", tests: ["test/fake-relay.test.ts"] },
	],
	// 此 Electron 集成脚本不是 Vitest 测试，常规门禁用组件侧 HTML 与 Mermaid 隔离合同。
	...["markdown-isolation.fixture.ts", "markdown-isolation.test.mjs"].map((name) => [
		`apps/desktop/scripts/${name}`,
		desktopTests("src/renderer/domains/conversation/components/blocks/MarkdownRichContent.test.tsx"),
	]),
	// Chromium builds the fixture and its real styles with Vite, outside Vitest's dependency graph.
	...[
		"apps/desktop/scripts/markdown-link-icon.fixture.tsx",
		"apps/desktop/scripts/markdown-link-icon.node-test.mjs",
		"packages/theme-ui/src/styles.css",
		"packages/theme-ui/src/chat/AskUserQuestionView.tsx",
		"packages/theme-ui/src/chat/AssistantMessageView.tsx",
		"packages/theme-ui/src/chat/EditDiffView.tsx",
		"packages/theme-ui/src/chat/KnowledgeToolViews.tsx",
		"packages/theme-ui/src/chat/MessageBlockSegmentsView.tsx",
		"packages/theme-ui/src/chat/UserMessageView.tsx",
	].map((source) => [
		source,
		desktopTests("src/renderer/domains/conversation/components/blocks/MarkdownLinkBadge.layout.test.ts"),
	]),
	// 侧栏项目区与对话区的视图由桌面侧栏面板测试以真实组件渲染并交互。
	...[
		"packages/theme-ui/src/project/SidebarProjectDisclosure.tsx",
		"packages/theme-ui/src/project/DefaultConversationSectionView.tsx",
		"packages/theme-ui/src/sidebar/AddProjectMenuTriggerView.tsx",
		"packages/theme-ui/src/sidebar/SidebarSectionActionButton.tsx",
	].map((source) => [source, desktopTests(PROJECTS_PANEL_TEST)]),
	// 项目会话列表旧的「展开全部」适配器已无引用，分批展开由项目组流程测试覆盖。
	...[
		"apps/desktop/src/renderer/domains/project/components/sidebar/projects/ProjectSessions.tsx",
		"apps/desktop/src/renderer/domains/project/hooks/useProjectSessionsModel.ts",
	].map((source) => [
		source,
		desktopTests("src/renderer/domains/project/components/sidebar/projects/ProjectGroup.sessions.test.tsx"),
	]),
	[
		"packages/theme-ui/src/project/DefaultSessionRowView.tsx",
		desktopTests(
			PROJECTS_PANEL_TEST,
			"src/renderer/domains/project/components/sidebar/projects/panel/DefaultSessionRowView.test.tsx",
		),
	],
	// Real Electron geometry covers the shared shell together with desktop's macOS background rules.
	...[
		"packages/theme-ui/src/layout/AppFrame.tsx",
		"apps/desktop/src/renderer/styles.css",
		"apps/desktop/e2e/fixtures/app-frame-layout.tsx",
		"apps/desktop/scripts/app-frame-layout.node-test.mjs",
	].map((source) => [source, desktopTests("src/renderer/root-layout/AppFrame.layout.test.ts")]),
	// The width fixture and its real Electron runner are loaded only in a subprocess.
	...[
		"apps/desktop/e2e/fixtures/conversation-content-width.tsx",
		"apps/desktop/scripts/conversation-content-width.node-test.mjs",
	].map((source) => [
		source,
		desktopTests("src/renderer/domains/conversation/components/chat-view/ChatContentBand.layout.test.ts"),
	]),
	["apps/desktop/src/renderer/remote-desktop-host.ts", desktopTests("src/renderer/remote-desktop-host.test.ts")],
	// 编译脚本同时影响 CLI 构建和 Desktop 受管进程；类型声明不参与运行时联测。
	...["compile-standalone.mjs", "compile-standalone-entry.mjs"].map((file) => [
		`apps/cli-host/scripts/${file}`,
		[standaloneBuildTests, cliDurableTests, managedModelTests],
	]),
	["apps/cli-host/scripts/compile-standalone-entry.d.mts", standaloneBuildTests],
	// 纯类型合同由真实事件生产者、Inbox 及受管目录共同验证。
	[
		"packages/runtime-core/src/contracts.ts",
		[
			{
				workspaceKey: "runtime-core",
				tests: ["test/session-event-producers.test.ts", "test/runtime-host/execution-mode-turn-boundary.test.ts"],
			},
			{
				workspaceKey: "runtime-node",
				tests: ["test/durable-catalog.test.ts", "test/root-entry.test.ts", "src/durable-session/view.test.ts"],
			},
		],
	],
	// 后台命令服务仅声明类型，前后台交接及输出合同由 Node 宿主测试覆盖。
	[
		"packages/runtime-tools/src/coding/host/background-command-service.ts",
		{
			workspaceKey: "runtime-node",
			tests: [
				"test/coding-suite/command/background-command-lifecycle.test.ts",
				"test/coding-suite/command/background-command-runtime-contract.test.ts",
			],
		},
	],
	...["automation-notifier.ts", "automation-notifier.test.ts"].map((file) => [
		`apps/desktop/src/main/scheduler/${file}`,
		desktopTests("src/main/scheduler/task-executor.test.ts"),
	]),
	// 退役旧源后，直接从当前宿主入口确认旧设置、目录和任务均不参与读取。
	...[
		"apps/desktop/src/main/plugins/plugin-legacy-settings-migration.ts",
		"apps/desktop/src/main/plugins/plugin-legacy-settings-migration.test.ts",
	].map((source) => [source, desktopTests("src/main/plugins/plugin-catalog-isolation.test.ts")]),
	...[
		"apps/desktop/src/main/scheduler/automation-migration.ts",
		"apps/desktop/src/main/scheduler/automation-migration.test.ts",
		"apps/desktop/src/main/scheduler/desktop-scheduler-wiring.ts",
	].map((source) => [source, desktopTests("src/main/scheduler/task-storage.test.ts")]),
	// 宿主向插件转发的导出清单是手写字符串：漏列会让插件在 load-definition 阶段整份失败
	// （0.6.9 的 Git 面板即如此），由契约测试比对清单与真实导出的全集。
	[
		"apps/desktop/src/main/plugins/plugin-protocol.ts",
		desktopTests("src/main/plugins/plugin-protocol-contract.test.ts"),
	],
	// `edit` 的锚点模式由内容定位取代（ADR-0157）：这两个源文件与其测试已删除，行为由新测试覆盖。
	...[
		"packages/runtime-node/src/coding/shared/anchors.ts",
		"packages/runtime-node/test/coding-suite/shared/anchors.test.ts",
	].map((source) => [
		source,
		{ workspaceKey: "runtime-node", tests: ["test/coding-suite/shared/numbered-lines.test.ts"] },
	]),
	...[
		"packages/runtime-node/src/coding/tools/edit/anchor-edit.ts",
		"packages/runtime-node/test/coding-suite/edit/edit-anchors.test.ts",
	].map((source) => [
		source,
		{
			workspaceKey: "runtime-node",
			tests: ["test/coding-suite/edit/edit-block.test.ts", "test/coding-suite/edit/edit-runtime-contract.test.ts"],
		},
	]),
	[
		"packages/ai/src/providers/google-stream/request.ts",
		{ workspaceKey: "ai", tests: ["test/google-native-adapters.test.ts"] },
	],
	// 模型目录由测试 setup 注入，不是可以直接执行的测试文件。
	["packages/ai/test/fixtures/model-catalog.ts", { workspaceKey: "ai", tests: ["test/model-fixtures.test.ts"] }],
	// Codex 专用协议下线：注册表锁定内置 API，标准 Responses 流由离线适配器合同承接。
	...[
		"src/providers/openai-codex-responses.ts",
		"src/providers/openai-codex/adapter.ts",
		"src/providers/openai-codex/events.ts",
		"src/providers/openai-codex/options.ts",
		"src/providers/openai-codex/request.ts",
		"src/providers/openai-codex/stream.ts",
		"src/providers/openai-codex/websocket.ts",
		"test/openai-codex-stream.test.ts",
	].map((source) => [
		`packages/ai/${source}`,
		{ workspaceKey: "ai", tests: ["test/openai-responses-adapters.test.ts", "test/stream-model.test.ts"] },
	]),
	["packages/coding-agent/src/features/goal/goal-feature.ts", goalTests],
	["packages/coding-agent/src/features/goal/goal-runtime.ts", goalTests],
	["packages/coding-agent/src/features/goal/goal-session-extension.ts", goalTests],
	[
		"apps/desktop/src/renderer/domains/conversation/connectors/team/TeamModelSelector.tsx",
		desktopTests(TEAM_MODEL_SELECTOR_TEST),
	],
	[
		"packages/theme-ui/src/chat/ModelSelectorTrigger.tsx",
		desktopTests(MODEL_SELECTOR_VIEW_TEST, TEAM_MODEL_SELECTOR_TEST),
	],
	["packages/ui/src/dropdown-menu.tsx", desktopTests(MODEL_SELECTOR_VIEW_TEST)],
	["packages/theme-ui/src/chat/ModelSelectorView.tsx", desktopTests(MODEL_SELECTOR_VIEW_TEST)],
	...["packages/theme-ui/src/chat/SendButton.tsx", "packages/theme-ui/src/chat/send-button.css"].map((source) => [
		source,
		desktopTests(
			"src/renderer/domains/conversation/components/SendButton.test.tsx",
			"src/renderer/domains/conversation/services/stop-conversation-turn.test.tsx",
		),
	]),
	["packages/theme-ui/src/chat/index.ts", desktopTests(MODEL_SELECTOR_VIEW_TEST)],
	// 顶栏旧后台任务 badge 已迁至输入栏右上方展开列表（含终止与点击定位侧边栏），原文件已删除。
	...[
		"apps/desktop/src/renderer/domains/conversation/components/BackgroundTasksBadge.tsx",
		"apps/desktop/src/renderer/domains/conversation/hooks/useBackgroundTasksBadgeModel.ts",
		"packages/theme-ui/src/chat/BackgroundTasksBadgeView.tsx",
		"packages/theme-ui/src/chat/BackgroundTasksStatusBarView.tsx",
	].map((source) => [
		source,
		desktopTests(
			"src/renderer/domains/conversation/components/input-bar/InputBarBackgroundTasksStatus.test.tsx",
			"src/renderer/domains/conversation/components/input-bar/InputBarView.todo-position.test.tsx",
			"src/renderer/domains/conversation/hooks/header-capability-scopes.test.tsx",
		),
	]),
	// 输入栏只导出类型，运行时依赖图无法追踪到实际渲染后台任务的组件测试。
	...[
		"apps/desktop/src/renderer/domains/conversation/components/input-bar/types.ts",
		"packages/theme-ui/src/shared/ActivityStatusDot.tsx",
	].map((source) => [
		source,
		desktopTests(
			"src/renderer/domains/conversation/components/input-bar/InputBarBackgroundTasksStatus.test.tsx",
			"src/renderer/domains/conversation/components/input-bar/InputBarView.todo-position.test.tsx",
		),
	]),
	[
		"packages/theme-ui/src/registry.ts",
		desktopTests("src/renderer/domains/conversation/components/input-bar/InputBarBackgroundTasksStatus.test.tsx"),
	],
	[
		"packages/theme-ui/src/overlays/UpdateCheckerView.tsx",
		desktopTests("src/renderer/shared/components/UpdateChecker.test.tsx"),
	],
	[
		"packages/theme-ui/src/settings/GeneralSettingsView.tsx",
		desktopTests("src/renderer/domains/settings/components/GeneralSettings.test.tsx"),
	],
	[
		"packages/theme-ui/src/overlays/UpdateRestartDialogView.tsx",
		desktopTests(
			"src/renderer/shared/components/UpdateRestartDialog.test.tsx",
			"src/renderer/shared/components/UpdateChecker.test.tsx",
		),
	],
	[
		"packages/theme-ui/src/overlays/DiagnosticsExportDialogView.tsx",
		desktopTests(
			"src/renderer/shared/components/UpdateRestartDialog.test.tsx",
			"src/renderer/shared/components/useDiagnosticsExportDialogModel.test.tsx",
		),
	],
	[
		"packages/theme-ui/src/settings/ModelsFetchedModelsDrawerView.tsx",
		desktopTests("src/renderer/domains/settings/components/ModelsFetchedModelsDrawer.test.tsx"),
	],
	// 设置包 barrel 新增的导出由这个桌面测试从 `@pi-square-lab/theme-ui/settings` 消费。
	[
		"packages/theme-ui/src/settings/index.ts",
		desktopTests("src/renderer/domains/settings/components/ModelsFetchedModelsDrawer.test.tsx"),
	],
	...["magpie-handover", "magpie-legacy-preset"].flatMap((name) =>
		[".ts", ".test.ts"].map((suffix) => [
			`apps/desktop/src/main/models/${name}${suffix}`,
			desktopTests("src/main/ipc/settings.test.ts"),
		]),
	),
	[
		"packages/theme-ui/src/overlays/MagpieHandoverDialogView.tsx",
		desktopTests("src/renderer/shared/components/useMagpieHandoverDialogModel.test.tsx"),
	],
	// 原全局传输设置不能灌入当前端点；以模型设置服务的读写合同为准。
	...[
		"agent-settings/model-transport-settings.ts",
		"agent-settings/model-transport-settings.test.ts",
		"models/legacy-model-transport.ts",
		"models/legacy-model-transport.test.ts",
	].map((file) => [`apps/desktop/src/main/${file}`, desktopTests("src/main/models/model-settings-service.test.ts")]),
	...["retired-host-presets.ts", "retired-host-presets.test.ts"].map((file) => [
		`apps/desktop/src/main/agent-teams/${file}`,
		desktopTests(
			"src/main/agent-teams/agent-team-file-repository.test.ts",
			"src/main/agent-teams/agent-team-storage-layout.test.ts",
		),
	]),
	// 删除全局传输设置后，端点表单负责选择与保存，模型设置页保留全局网络选项。
	...[
		"ModelTransportSettingsSection.tsx",
		"ModelTransportSettingsSection.test.tsx",
		"useModelTransportSettingsModel.ts",
	].map((file) => [
		`apps/desktop/src/renderer/domains/settings/components/${file}`,
		desktopTests(
			"src/renderer/domains/settings/components/ModelsAiServicesSection.test.tsx",
			"src/renderer/domains/settings/components/ModelsProviderDialog.test.tsx",
			"src/renderer/domains/settings/components/ModelsSettingsView.test.tsx",
		),
	]),
	// 模型配置共享视图由桌面端对应组件测试以真实渲染与交互覆盖。
	[
		"packages/theme-ui/src/settings/MotionSelect.tsx",
		desktopTests(
			"src/renderer/domains/settings/components/ModelsAiServicesSection.test.tsx",
			"src/renderer/domains/settings/components/ModelsProviderDialog.test.tsx",
		),
	],
	[
		"packages/theme-ui/src/settings/AddAiServiceDialogView.tsx",
		desktopTests("src/renderer/domains/settings/components/ModelsAiServicesSection.test.tsx"),
	],
	[
		"packages/theme-ui/src/settings/ModelsProviderFormView.tsx",
		desktopTests("src/renderer/domains/settings/components/ModelsProviderDialog.test.tsx"),
	],
	[
		"packages/theme-ui/src/settings/ModelsProvidersSectionView.tsx",
		desktopTests(
			"src/renderer/domains/settings/components/ModelsAiServicesSection.test.tsx",
			"src/renderer/domains/settings/components/ModelsFetchedModelsDrawer.test.tsx",
		),
	],
	[
		"packages/theme-ui/src/settings/PresetProviderModelsListView.tsx",
		desktopTests("src/renderer/domains/settings/components/PresetProviderModelsList.test.tsx"),
	],
	[
		"packages/theme-ui/src/settings/PresetProviderRowView.tsx",
		desktopTests(
			"src/renderer/domains/settings/components/PresetProviderRow.test.tsx",
			"src/renderer/domains/settings/components/ModelsAiServicesSection.test.tsx",
		),
	],
	[
		"packages/theme-ui/src/settings/SettingsFormFields.tsx",
		desktopTests(
			"src/renderer/domains/settings/components/ModelsProviderDialog.test.tsx",
			"src/renderer/domains/settings/components/ModelsModelDialog.test.tsx",
		),
	],
	// 独立「自定义图片服务」已移除并统一收口至模型配置（ADR-0151 修订），旧管理器与测试已删除。
	...[
		"apps/desktop/src/main/media-generation/custom-image-provider-manager.ts",
		"apps/desktop/src/main/media-generation/custom-image-provider-manager.test.ts",
		"apps/desktop/src/main/media-generation/migrate-custom-image-providers.ts",
		"apps/desktop/src/main/media-generation/migrate-custom-image-providers.test.ts",
	].map((source) => [
		source,
		desktopTests(
			"src/main/capabilities/media-providers.test.ts",
			"src/main/media-generation/model-config-image-provider-bridge.test.ts",
			"src/renderer/domains/settings/components/useImageGenerationSettingsModel.test.tsx",
		),
	]),
	// 模型配置预设服务商分区已并入「添加 AI 服务」弹窗与已配置服务商列表，原组件已删除。
	...[
		"apps/desktop/src/renderer/domains/settings/components/PresetProvidersSection.tsx",
		"apps/desktop/src/renderer/domains/settings/components/PresetProvidersSectionView.tsx",
	].map((source) => [
		source,
		desktopTests(
			"src/renderer/domains/settings/components/ModelsAiServicesSection.test.tsx",
			"src/renderer/domains/settings/components/ModelsSettingsView.test.tsx",
			"src/renderer/domains/settings/components/usePresetProvidersSectionModel.test.tsx",
		),
	]),
	// 轮次审阅已从内置 Git 插件迁出为桌面端原生能力（ADR-0166），旧插件源码与测试已删除。
	...[
		"packages/plugins/presets/git/src/components/GitTurnCard.tsx",
		"packages/plugins/presets/git/src/components/ReviewAnnotations.tsx",
		"packages/plugins/presets/git/src/components/TurnFileRow.tsx",
		"packages/plugins/presets/git/src/components/TurnReviewView.tsx",
		"packages/plugins/presets/git/src/components/useTurnFileActions.tsx",
		"packages/plugins/presets/git/src/components/useTurnReview.ts",
		"packages/plugins/presets/git/src/git/reviewPrompt.ts",
		"packages/plugins/presets/git/src/git/turnReview.ts",
		"packages/plugins/presets/git/src/git/turnReviewStore.ts",
		"packages/plugins/presets/git/src/git/turnSnapshot.ts",
		"packages/plugins/presets/git/test/reviewPrompt.test.ts",
		"packages/plugins/presets/git/test/turnReview.test.ts",
		"packages/plugins/presets/git/test/turnReviewUi.test.tsx",
	].map((source) => [
		source,
		desktopTests(
			"src/main/turn-changes/turn-changes-service.test.ts",
			"src/renderer/domains/turn-review/components/TurnReview.test.tsx",
			"src/renderer/domains/turn-review/services/turn-review-services.test.ts",
		),
	]),
	// 设置侧栏与侧边栏导航共享视图/纯类型合同由桌面端组件测试经公开导出渲染覆盖（ADR-0167）。
	[
		"packages/theme-ui/src/settings/SettingsSidebarView.tsx",
		desktopTests("src/renderer/domains/settings/components/SettingsSidebar.test.tsx"),
	],
	[
		"packages/theme-ui/src/sidebar/SidebarNavMorePanel.tsx",
		desktopTests("src/renderer/domains/project/components/sidebar/SidebarNavMorePanel.test.tsx"),
	],
	...[
		"packages/theme-sdk/src/sidebar/types.ts",
		"packages/theme-ui/src/sidebar/SidebarNavigation.tsx",
		"packages/theme-ui/src/sidebar/DefaultSidebar.tsx",
	].map((source) => [
		source,
		desktopTests(
			"src/renderer/domains/project/components/sidebar/SidebarNavMorePanel.test.tsx",
			"src/renderer/domains/project/components/sidebar/SidebarNavigationIndicator.test.tsx",
		),
	]),
	// 设置内「更多选项」已迁出至主界面侧边栏「更多 → 插件配置」并统一走整页工作区路由（ADR-0167）。
	...[
		"apps/desktop/src/renderer/domains/settings/components/ExtensionsSettings.tsx",
		"apps/desktop/src/renderer/domains/settings/components/ExtensionsSettingsView.tsx",
		"apps/desktop/src/renderer/domains/settings/components/ExtensionsSettingsView.test.tsx",
		"apps/desktop/src/renderer/domains/settings/components/useExtensionsSettingsModel.ts",
	].map((source) => [
		source,
		desktopTests(
			"src/renderer/domains/project/components/sidebar/SidebarNavMorePanel.test.tsx",
			"src/renderer/domains/settings/registry.test.ts",
			"src/renderer/initialize-hosted-routes.test.ts",
		),
	]),
	// `plugin-sdk/src/ui.ts` 是纯类型与 JSDoc 合同，presets 入口文件由同包静态权限/配置测试验证。
	[
		"packages/plugins/plugin-sdk/src/ui.ts",
		{
			workspaceKey: "plugin-sdk",
			tests: ["test/public-api.test.ts", "test/manual-coverage.test.ts"],
		},
	],
	[
		"packages/plugins/presets/browser/src/index.tsx",
		{
			workspaceKey: "presets/browser",
			tests: ["test/manifest-permissions.test.ts", "test/browser-console.test.tsx"],
		},
	],
	[
		"packages/plugins/presets/git/src/index.tsx",
		{
			workspaceKey: "presets/git",
			tests: ["test/gitSettings.test.tsx", "test/tabVisibility.test.ts"],
		},
	],
	// plugin-sdk/src/command.ts 是纯类型合同，其运行时行为由桌面端命令执行器合同测试覆盖。
	[
		"packages/plugins/plugin-sdk/src/command.ts",
		desktopTests("src/main/plugins/command-runner.test.ts", "src/main/plugins/remote-command-runner.test.ts"),
	],
	// Git 插件提交正文改用宿主 Markdown 渲染器，旧 CommitMessage.tsx 已删除。
	[
		"packages/plugins/presets/git/src/components/graph/CommitMessage.tsx",
		{
			workspaceKey: "presets/git",
			tests: ["test/commitDetail.test.tsx"],
		},
	],
	// 设置侧栏分组/彩色图标与外观主题颜色合同由桌面端组件测试以公开入口覆盖。
	[
		"packages/theme-ui/src/settings/SettingsSidebarView.tsx",
		desktopTests("src/renderer/domains/settings/components/SettingsSidebar.test.tsx"),
	],
	[
		"packages/theme-sdk/src/appearance/types.ts",
		desktopTests("src/renderer/domains/settings/components/AppearanceSettingsView.test.tsx"),
	],
	// `updater.e2e.ts` 由 packaged Electron WDIO 流水线执行，不在 Desktop Vitest 依赖图内；
	// 在 `quality` 门禁下映射到其依赖的设置弹窗、关于页与更新检查器组件测试。
	[
		"apps/desktop/e2e/updater.e2e.ts",
		desktopTests(
			"src/renderer/domains/settings/components/AboutSettings.test.tsx",
			"src/renderer/domains/settings/components/SettingsModal.test.tsx",
			"src/renderer/shared/components/UpdateChecker.test.tsx",
		),
	],
	// 自动压缩改由后台控制器统一管理（ADR-0169），旧预触发缓存及其测试已删除。
	...[
		"packages/coding-agent/src/compaction/runtime/compaction-prefire-cache.ts",
		"packages/coding-agent/test/runtime-core/context-runtime/compaction-prefire-cache.test.ts",
	].map((source) => [
		source,
		{
			workspaceKey: "coding-agent",
			tests: ["test/runtime-core/context-runtime/background-compaction.test.ts"],
		},
	]),
	// MCP 渐进披露已并入通用工具按需披露阶段（ADR-0172），旧 MCP 专用延迟控制器与测试已删除。
	...[
		"packages/runtime-mcp/src/deferred-tool-controller.ts",
		"packages/runtime-mcp/src/deferred-tool-search.ts",
		"packages/runtime-mcp/test/deferred-tool-contract.test.ts",
	].map((source) => [
		source,
		{
			workspaceKey: "coding-agent",
			tests: [
				"test/features/tool-disclosure/tool-disclosure-partition.test.ts",
				"test/features/tool-disclosure/tool-search.test.ts",
			],
		},
	]),
	// 四个旧文档工具已由 read 原生读 PDF 与模型输入 OCR 投影取代（ADR-0171），旧源码与测试已删除。
	...[
		"packages/runtime-node/src/coding/host/doc-to-pdf-operations.ts",
		"packages/runtime-node/src/coding/host/specialized-tool-registrations.ts",
		"packages/runtime-node/src/coding/tools/doc-to-pdf/description.ts",
		"packages/runtime-node/src/coding/tools/doc-to-pdf/doc-to-pdf-tool.ts",
		"packages/runtime-node/src/coding/tools/doc-to-pdf/index.ts",
		"packages/runtime-node/src/coding/tools/doc-to-pdf/registration.ts",
		"packages/runtime-node/src/coding/tools/extract-text-from-image/description.ts",
		"packages/runtime-node/src/coding/tools/extract-text-from-image/extract-text-from-image-tool.ts",
		"packages/runtime-node/src/coding/tools/extract-text-from-image/index.ts",
		"packages/runtime-node/src/coding/tools/extract-text-from-image/registration.ts",
		"packages/runtime-node/src/coding/tools/extract-text-from-pdf/description.ts",
		"packages/runtime-node/src/coding/tools/extract-text-from-pdf/extract-text-from-pdf-tool.ts",
		"packages/runtime-node/src/coding/tools/extract-text-from-pdf/index.ts",
		"packages/runtime-node/src/coding/tools/extract-text-from-pdf/registration.ts",
		"packages/runtime-node/src/coding/tools/render-pdf-page/description.ts",
		"packages/runtime-node/src/coding/tools/render-pdf-page/index.ts",
		"packages/runtime-node/src/coding/tools/render-pdf-page/registration.ts",
		"packages/runtime-node/src/coding/tools/render-pdf-page/render-pdf-page-tool.ts",
		"packages/runtime-node/test/coding-suite/doc-to-pdf-operations.test.ts",
		"packages/runtime-node/test/coding-suite/specialized-tools-runtime-contract.test.ts",
	].map((source) => [
		source,
		{
			workspaceKey: "runtime-node",
			tests: ["test/coding-suite/read/read-pdf.test.ts", "test/coding-suite/node-tool-environment.test.ts"],
		},
	]),
	// 远程专用文档工具桥接随四个旧文档工具一并移除，远端 PDF 读取改由 read 复用 SSH 读流覆盖。
	...[
		"packages/runtime-ssh/src/remote-file-tool-bridge.ts",
		"packages/runtime-ssh/src/remote-file-tool-bridge.test.ts",
	].map((source) => [
		source,
		{
			workspaceKey: "runtime-ssh",
			tests: ["src/ssh-tool-environment.test.ts"],
		},
	]),
	// 团队模型选择器已复用单智能体 ModelSelectorView，旧独立面板组件与测试已删除。
	...[
		"packages/theme-ui/src/chat/InlineModelPicker.tsx",
		"packages/theme-ui/src/chat/InlineModelPicker.test.tsx",
		"packages/theme-ui/src/chat/ModelConfiguration.tsx",
		"packages/theme-ui/src/chat/ReasoningStepSlider.tsx",
	].map((source) => [source, desktopTests(TEAM_MODEL_SELECTOR_TEST, MODEL_SELECTOR_VIEW_TEST)]),
]);

function workspaceForFile(file) {
	return [...WORKSPACE_PACKAGES]
		.sort((left, right) => right.dir.length - left.dir.length)
		.find((pkg) => file === pkg.dir || file.startsWith(`${pkg.dir}/`));
}

function parsePnpmCommand(command) {
	const match = command.trim().match(/^pnpm\s+(.+)$/u);
	return match ? match[1].trim().split(/\s+/u).filter(Boolean) : null;
}

function staticVitestArgs(command) {
	const normalized = command.replaceAll("\\", "/");
	const match = normalized.match(/^node\s+\S*scripts\/quality\/run-vitest\.mjs(?:\s+(.*))?$/);
	if (!match) return null;
	return (match[1] ?? "")
		.trim()
		.split(/\s+/)
		.filter(Boolean)
		.filter((arg) => arg !== "--run");
}

function targetedTestConfiguration(testScript) {
	if (typeof testScript !== "string") return null;
	const commands = testScript.split(/\s*&&\s*/u);
	const vitestArgs = staticVitestArgs(commands.at(-1) ?? "");
	if (!vitestArgs) return null;
	const prerequisites = commands.slice(0, -1).map(parsePnpmCommand);
	if (prerequisites.some((command) => !command)) return null;
	return { prerequisites, vitestArgs };
}

function targetForWorkspace(grouped, workspace, selectionErrors) {
	let target = grouped.get(workspace.key);
	if (target) return target;
	const configuration = targetedTestConfiguration(workspace.scripts.test);
	if (!configuration) {
		selectionErrors.push(`${workspace.key} has no targeted Vitest entry point`);
		return null;
	}
	target = {
		key: workspace.key,
		dir: workspace.dir,
		packageName: workspace.name,
		prerequisites: configuration.prerequisites,
		vitestArgs: configuration.vitestArgs,
		directTests: [],
		relatedSources: [],
	};
	grouped.set(workspace.key, target);
	return target;
}

export function parseImpactArgs(args, root = repoRoot) {
	const dryRun = args.includes("--dry-run");
	const selection = parseFileSelectionArgs(
		args.filter((arg) => arg !== "--dry-run"),
		"origin/dev",
		root,
	);
	return { ...selection, dryRun };
}

function addTargetFile(grouped, workspace, relativeFile, selectionErrors) {
	if (!workspace.scripts.test) {
		selectionErrors.push(`${workspace.key} has no targeted test entry point for ${workspace.dir}/${relativeFile}`);
		return;
	}
	const target = targetForWorkspace(grouped, workspace, selectionErrors);
	if (!target) return;
	if (TEST_FILE_PATTERN.test(relativeFile)) target.directTests.push(relativeFile);
	else target.relatedSources.push(relativeFile);
}

function importedSpecifiers(file) {
	try {
		return ts.preProcessFile(readFileSync(file, "utf8"), true, true).importedFiles.map(({ fileName }) => fileName);
	} catch {
		return [];
	}
}

function dependencyImporterFiles(workspace, dependencies) {
	const packageRoot = join(repoRoot, workspace.dir);
	return walkFiles(packageRoot)
		.map((absolute) => ({
			absolute,
			relative: relative(packageRoot, absolute).replaceAll("\\", "/"),
		}))
		.filter(({ relative: relativeFile }) => /^(?:src|app|components|lib|test|tests|scripts)\//u.test(relativeFile))
		.filter(({ absolute }) =>
			importedSpecifiers(absolute).some((specifier) =>
				dependencies.some((dependency) => specifier === dependency || specifier.startsWith(`${dependency}/`)),
			),
		)
		.map(({ relative: relativeFile }) => relativeFile)
		.sort();
}

function companionTest(file, pathExists) {
	if (TEST_FILE_PATTERN.test(file)) return file;
	const extension = file.match(/\.[^./]+$/u)?.[0];
	if (!extension) return null;
	const candidate = `${file.slice(0, -extension.length)}.test${extension}`;
	return pathExists(candidate) ? candidate : null;
}

function qualityTestsForFiles(files, pathExists) {
	const tests = [];
	for (const file of files) {
		if (RUNTIME_CONTRACT_PATTERN.test(file)) {
			tests.push(PLUGIN_MANIFESTS_TEST);
			continue;
		}
		const contracts = REPOSITORY_CONTRACT_TESTS.get(file);
		if (contracts) {
			tests.push(...contracts);
			continue;
		}
		if (file.startsWith(".github/workflows/")) {
			tests.push(QUALITY_GATES_TEST);
			continue;
		}
		if (file.startsWith("scripts/")) {
			tests.push(companionTest(file, pathExists) ?? QUALITY_GATES_TEST);
			continue;
		}
		if (file === "package.json" || file === "turbo.json") tests.push(QUALITY_GATES_TEST);
	}
	return [...new Set(tests)].sort();
}

function workspaceDeclaredDependencies(workspace) {
	try {
		const pkg = JSON.parse(readFileSync(join(repoRoot, workspace.dir, "package.json"), "utf8"));
		return new Set([
			...Object.keys(pkg.dependencies ?? {}),
			...Object.keys(pkg.devDependencies ?? {}),
			...Object.keys(pkg.optionalDependencies ?? {}),
			...Object.keys(pkg.peerDependencies ?? {}),
		]);
	} catch {
		return new Set();
	}
}

export function createImpactTestPlan(
	files,
	pathExists = (file) => existsSync(join(repoRoot, file)),
	{ lockfileImpacts = [] } = {},
) {
	const normalizedFiles = [...new Set(files.map((file) => file.replaceAll("\\", "/")))].sort();
	const qualityTestsSet = new Set(qualityTestsForFiles(normalizedFiles, pathExists));
	const selectionErrors = [];

	const grouped = new Map();
	// 锁文件反查到的 importer 也可能是由测试子进程启动的入口，必须复用已有显式合同。
	function addSource(workspace, relativeFile) {
		const file = `${workspace.dir}/${relativeFile}`;
		const contracts = REPOSITORY_CONTRACT_TESTS.get(file);
		if (contracts) {
			for (const test of contracts) qualityTestsSet.add(test);
			return;
		}
		const mapped = EXPLICIT_SOURCE_TESTS.get(file);
		if (mapped) {
			for (const entry of Array.isArray(mapped) ? mapped : [mapped]) {
				const testWorkspace = WORKSPACE_PACKAGES.find((candidate) => candidate.key === entry.workspaceKey);
				const missingTests = entry.tests.filter((test) => !pathExists(`${testWorkspace?.dir ?? ""}/${test}`));
				if (!testWorkspace?.scripts.test || missingTests.length > 0) {
					selectionErrors.push(`${file} has an invalid explicit test mapping`);
					continue;
				}
				const target = targetForWorkspace(grouped, testWorkspace, selectionErrors);
				target?.directTests.push(...entry.tests);
			}
			return;
		}
		if (!pathExists(file)) {
			selectionErrors.push(`${file} was deleted; add an explicit regression test or mapping`);
			return;
		}
		if (RUNTIME_CONTRACT_PATTERN.test(file) || PACKAGE_CONFIG_PATTERN.test(relativeFile)) return;
		if (CODE_FILE_PATTERN.test(relativeFile)) addTargetFile(grouped, workspace, relativeFile, selectionErrors);
	}
	for (const file of normalizedFiles) {
		if (file.startsWith("scripts/") || ROOT_GLOBAL_TEST_FILES.has(file)) continue;
		const workspace = workspaceForFile(file);
		if (workspace) addSource(workspace, file.slice(workspace.dir.length + 1));
	}
	for (const impact of lockfileImpacts) {
		const workspace = WORKSPACE_PACKAGES.find((candidate) => candidate.key === impact.key);
		if (!workspace) {
			selectionErrors.push(`pnpm-lock.yaml changed unknown workspace ${impact.key}`);
			continue;
		}
		if (impact.dependencies.length === 0) {
			selectionErrors.push(`pnpm-lock.yaml changed ${impact.key} without an identifiable direct dependency`);
			continue;
		}
		const unmappedDependencies = [];
		for (const dependency of impact.dependencies) {
			const explicitTests = EXPLICIT_LOCKFILE_DEPENDENCY_TESTS.get(`${impact.key}:${dependency}`);
			if (!explicitTests) {
				unmappedDependencies.push(dependency);
				continue;
			}
			const missingTests = explicitTests.filter((test) => !pathExists(test));
			if (missingTests.length > 0) {
				selectionErrors.push(
					`pnpm-lock.yaml dependency ${impact.key}:${dependency} has an invalid explicit test mapping`,
				);
				continue;
			}
			for (const test of explicitTests) qualityTestsSet.add(test);
		}
		if (unmappedDependencies.length === 0) continue;
		const importers = dependencyImporterFiles(workspace, unmappedDependencies);
		if (importers.length === 0) {
			const declared = workspaceDeclaredDependencies(workspace);
			const allRemoved = unmappedDependencies.every((dep) => !declared.has(dep));
			if (allRemoved && grouped.has(workspace.key)) continue;
			selectionErrors.push(
				`pnpm-lock.yaml changed ${impact.key} dependencies ${unmappedDependencies.join(", ")} without importing source files`,
			);
			continue;
		}
		for (const relativeFile of importers) addSource(workspace, relativeFile);
	}

	const qualityTests = [...qualityTestsSet].sort();
	const runQuality = qualityTests.length > 0;

	const targets = [...grouped.values()]
		.map((target) => ({
			...target,
			directTests: [...new Set(target.directTests)].sort(),
			relatedSources: [...new Set(target.relatedSources)].sort(),
		}))
		.sort((left, right) => left.key.localeCompare(right.key));
	const buildSourceKeys = new Set([
		...qualityTests.flatMap((test) => QUALITY_TEST_SOURCE_WORKSPACES.get(test) ?? []),
		...targets.map((target) => target.key),
	]);

	return {
		buildDependencies: buildableTestDependencies([...buildSourceKeys]),
		files: normalizedFiles,
		lockfileImpacts,
		qualityTests,
		runQuality,
		selectionErrors: [...new Set(selectionErrors)].sort(),
		targets,
	};
}

function runCapturedNode(args, cwd) {
	const result = spawnSync(process.execPath, args, {
		cwd,
		encoding: "utf8",
		env: process.env,
		maxBuffer: 64 * 1024 * 1024,
		shell: false,
	});
	if (result.stdout) process.stdout.write(result.stdout);
	if (result.stderr) process.stderr.write(result.stderr);
	if (result.error) console.error(result.error.message);
	return {
		code: result.status ?? 1,
		output: `${result.stdout ?? ""}\n${result.stderr ?? ""}`,
	};
}

// Windows CreateProcess 限制为 32767 个 UTF-16 码元。为 Node 和包装器路径留出空间。
const VITEST_ARGUMENT_BUDGET = 30_000;
// Vitest 5 的 related 空匹配提示多了 affected。不能把真实失败当成排重后的空测试重试。
const NO_RELATED_TESTS = /No (?:affected )?test (?:files|suite) found/iu;

function argumentSize(args) {
	return args.reduce((size, arg) => size + arg.length + 3, 0);
}

function* vitestBatches(files, fixedArgs) {
	const budget = VITEST_ARGUMENT_BUDGET - argumentSize(fixedArgs);
	let batch = [];
	let used = 0;
	for (const file of files) {
		const size = file.length + 3;
		if (batch.length && used + size > budget) {
			yield batch;
			batch = [];
			used = 0;
		}
		batch.push(file);
		used += size;
	}
	if (batch.length) yield batch;
}

export function runTargetedTests(
	target,
	{ run = runCommand, runCapturedNodeCommand = runCapturedNode, logOk = ok, logError = console.error } = {},
) {
	const cwd = join(repoRoot, target.dir);
	const runner = join(repoRoot, "scripts/quality/run-vitest.mjs");
	for (const prerequisite of target.prerequisites) {
		logOk(`[test:impact] ${target.key}: prerequisite pnpm ${prerequisite.join(" ")}`);
		const prerequisiteCode = run("pnpm", prerequisite, { cwd });
		if (prerequisiteCode !== 0) return prerequisiteCode;
	}
	const directArgs = [runner, "--run", ...target.vitestArgs];
	for (const batch of vitestBatches(target.directTests, directArgs)) {
		logOk(`[test:impact] ${target.key}: direct tests ${batch.join(", ")}`);
		const code = run(process.execPath, [...directArgs, ...batch], { cwd });
		if (code !== 0) return code;
	}
	if (target.relatedSources.length === 0) return 0;

	const flags = ["--run", "--passWithNoTests=false", ...target.vitestArgs];
	const excludes = target.directTests.map((test) => `--exclude=${test}`);
	// 排重参数本身过长时宁可重跑直接用例，也不能截掉待测源码。
	const dedupe = argumentSize(excludes) > 20_000 ? [] : excludes;
	const fixedArgs = [runner, "related", ...flags, ...dedupe];
	for (const batch of vitestBatches(target.relatedSources, fixedArgs)) {
		logOk(`[test:impact] ${target.key}: tests related to ${batch.join(", ")}`);
		const relatedBaseArgs = [runner, "related", ...batch, ...flags];
		const related = runCapturedNodeCommand([...relatedBaseArgs, ...dedupe], cwd);
		if (related.code === 0) continue;
		if (!NO_RELATED_TESTS.test(related.output)) return related.code;

		// 当变更源码的唯一关联测试恰好已在同批次 directTests 中运行并被 --exclude 排除时，
		// 用不带 --exclude 的 vitest related 复核依赖图；若仍找不到关联测试则继续失败。
		if (dedupe.length > 0) {
			const verifyDirectCoverage = runCapturedNodeCommand(relatedBaseArgs, cwd);
			if (verifyDirectCoverage.code === 0) continue;
			if (!NO_RELATED_TESTS.test(verifyDirectCoverage.output)) {
				return verifyDirectCoverage.code;
			}
		}
		logError(`[test:impact] ${target.key}: no related tests found; add a regression test or explicit test mapping`);
		return 1;
	}
	return 0;
}

function printPlan(plan, selection) {
	console.log(
		selection.files.length > 0
			? `[test:impact] scope=explicit files=${selection.files.length}`
			: `[test:impact] scope=git base=${selection.base}`,
	);
	console.log(`[test:impact] changed files: ${plan.files.length}`);
	if (plan.runQuality) console.log(`[test:impact] quality tests: ${plan.qualityTests.join(", ")}`);
	if (plan.buildDependencies.length > 0) {
		console.log(`[test:impact] build dependencies: ${plan.buildDependencies.join(", ")}`);
	}
	for (const target of plan.targets) {
		const mode = `direct=${target.directTests.length}, related=${target.relatedSources.length}`;
		console.log(`[test:impact] ${target.key}: ${mode}`);
	}
	if (plan.selectionErrors.length > 0) {
		console.log(`[test:impact] selection errors: ${plan.selectionErrors.join("; ")}`);
	}
}

export function runImpactTestPlan(plan, { run = runCommand, logOk = ok } = {}) {
	if (plan.selectionErrors.length > 0) return 1;

	// Build before quality tests too: they may import workspace sources whose dependencies resolve to `dist/**`.
	if (plan.buildDependencies.length > 0) {
		logOk(`[test:impact] building workspace dependencies: ${plan.buildDependencies.join(", ")}`);
		const buildCode = run("pnpm", [
			"exec",
			"turbo",
			"run",
			"build",
			"--summarize",
			...plan.buildDependencies.map((packageName) => `--filter=${packageName}`),
		]);
		if (buildCode !== 0) return buildCode;
	}

	if (plan.runQuality) {
		const qualityCode = run(process.execPath, [
			join(repoRoot, "scripts/quality/run-vitest.mjs"),
			"--run",
			...plan.qualityTests,
		]);
		if (qualityCode !== 0) return qualityCode;
	}
	if (plan.targets.length === 0) {
		logOk("[test:impact] no affected testable code; skip");
		return 0;
	}

	for (const target of plan.targets) {
		const code = runTargetedTests(target, { run, logOk });
		if (code !== 0) return code;
	}
	return 0;
}

export function main(args = process.argv.slice(2)) {
	try {
		const selection = parseImpactArgs(args);
		const files = selection.files.length > 0 ? selection.files : changedFiles(selection.base);
		const lockfileImpacts = changedDependencyImpacts(files, selection.base);
		const plan = createImpactTestPlan(files, undefined, { lockfileImpacts });
		printPlan(plan, selection);
		if (plan.selectionErrors.length > 0) return 1;
		if (files.length === 0 || selection.dryRun) return 0;
		return runImpactTestPlan(plan);
	} catch (error) {
		console.error(`[test:impact] ${error instanceof Error ? error.message : String(error)}`);
		return 1;
	}
}

if (isDirectRun(import.meta.url)) process.exit(main());
