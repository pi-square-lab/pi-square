import { readFileSync } from "node:fs";
import { builtinModules, createRequire } from "node:module";
import { resolve } from "node:path";
import { defineConfig, loadEnv, type Plugin } from "vite";
import { resolveMainBundleExternals } from "./scripts/packaged-native-dependencies.mjs";
import {
	resolveSpeechInputBuildConfig,
	SPEECH_INPUT_ENABLED_ENV,
} from "./scripts/speech-input-build-config.js";
import { resolveMarketplaceDefaults } from "./src/main/abilities/open-marketplace/official-marketplace-source.js";

function toolkitSourceAlias(): Plugin {
	return {
		name: "toolkit-source-alias",
		resolveId(source) {
			if (source === "@pi-square/toolkit") {
				return resolve(process.cwd(), "../../packages/toolkit/src/index.ts");
			}
			if (source.startsWith("@pi-square/toolkit/")) {
				return resolve(process.cwd(), `../../packages/toolkit/src/${source.slice("@pi-square/toolkit/".length)}.ts`);
			}
			return null;
		},
	};
}

/**
 * codemode 沙箱读取的 QuickJS wasm。pi-codemode 默认从自己的包目录解析它，
 * 主进程 bundle 里没有那个目录，所以随构建输出到 dist/main，由 agent-runtime/codemode-assets.ts 传给 coding-agent。
 */
function codemodeWasmAsset(): Plugin {
	return {
		name: "codemode-wasm-asset",
		generateBundle() {
			const wasmPath = createRequire(resolve(process.cwd(), "package.json")).resolve("quickjs-wasi/quickjs.wasm");
			this.emitFile({ type: "asset", fileName: "quickjs.wasm", source: readFileSync(wasmPath) });
		},
	};
}

export default defineConfig(({ mode }) => {
	// 允许通过 PI_SQUARE_BUILD_ENV 覆盖构建模式，方便 dist:*:test 等组合脚本从外层注入，
	// 而不必给每个平台/格式的脚本都复刻一遍。
	// 默认值：vite build 命令的 mode（不指定时为 production）。
	const effectiveMode = process.env.PI_SQUARE_BUILD_ENV || mode;
	const env = loadEnv(effectiveMode, process.cwd(), "PI_SQUARE_");
	for (const [key, value] of Object.entries(process.env)) {
		if (key.startsWith("PI_SQUARE_") && value !== undefined) env[key] = value;
	}
	const speechInputBuildConfig = resolveSpeechInputBuildConfig({ env });
	const developmentWorkspacePackages =
		effectiveMode === "development"
			? [/^@pi-square\/(?:action-rpc|ai|coding-agent|remote-control|runtime-core)(?:\/|$)/]
			: [];
	const sourcemapEnabled = (process.env.PI_SQUARE_MAIN_SOURCEMAP ?? env.PI_SQUARE_MAIN_SOURCEMAP) === "true";

	console.log(
		`[vite.main.config] mode=${effectiveMode}, speechInput=${speechInputBuildConfig.enabled}`,
	);

	// 不把用户根、凭据、签名或发布变量随主进程固化。仅内联构建时开关。
	const define: Record<string, string> = {};
	for (const key of ["PI_SQUARE_BUILD_ENV", "PI_SQUARE_TENANT", "PI_SQUARE_SHOW_UI_THEME"]) {
		if (env[key] !== undefined) define[`process.env.${key}`] = JSON.stringify(env[key]);
	}
	define[`process.env.${SPEECH_INPUT_ENABLED_ENV}`] = JSON.stringify(String(speechInputBuildConfig.enabled));
	const marketplace = resolveMarketplaceDefaults(
		env.PI_SQUARE_OPEN_MARKETPLACE_REPOSITORY,
		env.PI_SQUARE_OPEN_MARKETPLACE_REF,
		env.PI_SQUARE_OPEN_MARKETPLACE_ARCHIVE_URL,
	);
	define["process.env.PI_SQUARE_OPEN_MARKETPLACE_REPOSITORY"] = JSON.stringify(marketplace.repository);
	define["process.env.PI_SQUARE_OPEN_MARKETPLACE_REF"] = JSON.stringify(marketplace.ref);
	define["process.env.PI_SQUARE_OPEN_MARKETPLACE_ARCHIVE_URL"] = JSON.stringify(marketplace.archiveUrl);

	return {
		define,
		plugins: [toolkitSourceAlias(), codemodeWasmAsset()],
		resolve: {
			alias: [
				{
					find: /^@pi-square\/remote-desktop$/,
					replacement: resolve(process.cwd(), "../../packages/remote-desktop/src/index.ts"),
				},
				{ find: "x11", replacement: resolve(process.cwd(), "src/main/shims/x11.ts") },
				// Electron 的 Node 没有 node:sqlite。undici 的惰性探测被 Rollup 提升成
				// chunk 顶层静态 import，真实内置模块缺失会让整个 chunk 加载失败，
				// 连带 EnvHttpProxyAgent 装不上（详见 shims/node-sqlite.ts）。
				{ find: "node:sqlite", replacement: resolve(process.cwd(), "src/main/shims/node-sqlite.ts") },
			],
		},
		build: {
			lib: {
				entry: {
					index: resolve(process.cwd(), "src/main/entry.ts"),
					// uiohook 宿主 worker 线程独立入口：与 index.js 同目录输出，
					// 运行时由 uiohook-gestures.ts 按同目录路径拼接后交给 new Worker()。
					"uiohook-worker": resolve(process.cwd(), "src/main/uiohook-worker.ts"),
					"storage-scan-worker": resolve(process.cwd(), "src/main/storage-scan-worker.ts"),
					"png-encode-worker": resolve(process.cwd(), "src/main/png-encode-worker.ts"),
					"codemode-worker": resolve(process.cwd(), "src/main/codemode-worker.ts"),
					...(speechInputBuildConfig.enabled
						? { "speech-input-host": resolve(process.cwd(), "src/main/speech-input-host.ts") }
						: {}),
				},
				formats: ["es"],
				fileName: (_format, entryName) => `${entryName}.js`,
			},
			outDir: resolve(process.cwd(), "dist/main"),
			emptyOutDir: true,
			rolldownOptions: {
				// 主进程是 Node ESM；默认的浏览器 shim 无法加载 CJS 依赖顶层的 require("fs")。
				platform: "node",
				external: [
					"electron",
					// node:sqlite 走上面的 shim，不能标成 external：标了 external 就会
					// 在产物里留下对真实内置模块的静态 import，而 Electron 没有它。
					...builtinModules.filter((m) => m !== "sqlite" && m !== "node:sqlite"),
					...builtinModules.filter((m) => m !== "sqlite" && m !== "node:sqlite").map((m) => `node:${m}`),
					...developmentWorkspacePackages,
					// 运行时依赖（photon-node / electron-updater / uiohook-napi / ws / koffi 等）
					// 的清单在 scripts/packaged-native-dependencies.mjs：那里同时驱动
					// prepare-pack 的 staging，两边不会再各写一份而漏掉其中之一。
					...resolveMainBundleExternals(),
				],
			},
			minify: false,
			sourcemap: sourcemapEnabled,
		},
	};
});
