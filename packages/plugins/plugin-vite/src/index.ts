import { federation, type ModuleFederationOptions } from "@module-federation/vite";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parsePluginManifest } from "@pi-square-lab/plugin-sdk/manifest";
import type { Plugin, PluginOption } from "vite";
import {
	createPiSquarePluginDevPlugins,
	isPiSquarePluginDevServer,
	PI_SQUARE_PLUGIN_DEV_ENTRY_ID,
} from "./dev-vite-plugins.js";
import { createPluginBuildWarningFilter } from "./build-warning-filter.js";
import { createHostThemeBridgePlugin } from "./host-theme.js";
import { type CreatePiSquarePluginPackageOptions, createPiSquarePluginPackage } from "./pack.js";
import { assertPluginPermissionContract } from "./permission-contract.js";
import { createPluginStyleScopePlugin } from "./style-scope.js";
import { createPluginLoggerBindingPlugin } from "./plugin-logger.js";

const SHARED_REACT_COMMONJS_BRIDGE_ID = "virtual:pi-square-plugin-shared-react-commonjs";
const RESOLVED_SHARED_REACT_COMMONJS_BRIDGE_ID = `\0${SHARED_REACT_COMMONJS_BRIDGE_ID}`;
const STATIC_REACT_REQUIRE_PATTERN = /\brequire\s*\(\s*(["'])react\1\s*\)/gu;

export interface PiSquarePluginPackageOptions extends Omit<CreatePiSquarePluginPackageOptions, "rootDir" | "distDir"> {
	enabled?: boolean;
}

export interface PiSquarePluginFederationOptions {
	name: string;
	expose?: string;
	entry?: string;
	manifestFileName?: string;
	remoteEntryFileName?: string;
	/** Share the host design-system primitives exposed by `@pi-square-lab/ui`. */
	hostUi?: boolean;
	/** Share the narrow host UI contract exposed by `@pi-square-lab/theme-ui/plugin-ui`. */
	hostThemeUi?: boolean;
	shared?: ModuleFederationOptions["shared"];
	package?: boolean | PiSquarePluginPackageOptions;
}

export function createPiSquarePluginFederationConfig(options: PiSquarePluginFederationOptions): ModuleFederationOptions {
	const expose = options.expose ?? "./plugin";
	const entry = options.entry ?? "./src/index.tsx";
	return {
		name: options.name,
		filename: options.remoteEntryFileName ?? "remoteEntry.js",
		exposes: {
			[expose]: entry,
		},
		manifest: {
			fileName: options.manifestFileName ?? "mf-manifest.json",
		},
		dts: false,
		shared: {
			"@pi-square-lab/plugin-sdk": {
				singleton: true,
				import: false,
				requiredVersion: "*",
			},
			react: {
				singleton: true,
				import: false,
				requiredVersion: "*",
			},
			"react-dom": {
				singleton: true,
				import: false,
				requiredVersion: "*",
			},
			// Match host plugin-shared-modules (tldraw remotes may require this subpath).
			"react-dom/client": {
				singleton: true,
				import: false,
				requiredVersion: "*",
			},
			...(options.hostUi
				? {
						// Host design-system primitives; runtime provided by desktop-app share scope.
						"@pi-square-lab/ui": {
							singleton: true,
							import: false,
							requiredVersion: "*",
						},
					}
				: {}),
			...(options.hostThemeUi
				? {
						// Host-built UI components (model selector, …); opt in to keep unrelated plugins decoupled.
						"@pi-square-lab/theme-ui/plugin-ui": {
							singleton: true,
							import: false,
							requiredVersion: "*",
						},
					}
				: {}),
			...options.shared,
		},
	};
}

function createBuildDefaultsPlugin(entry: string, options: Pick<PiSquarePluginFederationOptions, "hostUi">): Plugin {
	return {
		name: "pi-square-plugin-build-defaults",
		apply: "build",
		config() {
			return {
				// Plugin remotes run inside the host page. Absolute asset URLs like
				// `/icon.png` resolve against the host origin (desktop-app public/), not
				// the remote. Prefer inlining small assets; large ones still go under
				// assets/ and rely on MF publicPath, but never land on host public/.
				build: {
					assetsInlineLimit: 32 * 1024,
					rollupOptions: {
						input: entry,
						// Host-provided singletons (see desktop-app plugin-shared-modules + pi-square-host protocol).
						external: [
							"@pi-square-lab/plugin-sdk",
							...(options.hostUi
								? [
										"@pi-square-lab/ui",
										// 旧源码名仍映射到宿主；已构建的旧 remote 则由 Desktop share scope 兼容。
										"@pi-square/ui",
									]
								: []),
							"@pi-square-lab/theme-ui/plugin-ui",
							"@pi-square/theme-ui/plugin-ui",
						],
						output: {
							assetFileNames(assetInfo) {
								return assetInfo.names.some((name) => name.endsWith(".css"))
									? "style.css"
									: "assets/[name]-[hash][extname]";
							},
							paths: {
								"@pi-square-lab/plugin-sdk": "pi-square-host://plugin-sdk",
								"@pi-square-lab/ui": "pi-square-host://ui",
								"@pi-square/ui": "pi-square-host://ui",
								"@pi-square-lab/theme-ui/plugin-ui": "pi-square-host://theme-ui-plugin",
								"@pi-square/theme-ui/plugin-ui": "pi-square-host://theme-ui-plugin",
							},
						},
					},
				},
			};
		},
	};
}

// Module Federation exposes shared React through a virtual ESM module. Routing
// static CommonJS requires through this namespace keeps Rollup's generated
// bindings stable when dependencies such as use-sync-external-store are bundled.
function createSharedReactCommonJsBridgePlugin(): Plugin {
	return {
		name: "pi-square-plugin-shared-react-commonjs-bridge",
		apply: "build",
		enforce: "pre",
		transform(code) {
			if (!code.includes("require") || !code.includes("react")) return;
			const transformed = code.replace(
				STATIC_REACT_REQUIRE_PATTERN,
				`require(${JSON.stringify(SHARED_REACT_COMMONJS_BRIDGE_ID)})`,
			);
			if (transformed === code) return;
			return { code: transformed, map: null };
		},
		resolveId(id) {
			if (id === SHARED_REACT_COMMONJS_BRIDGE_ID) return RESOLVED_SHARED_REACT_COMMONJS_BRIDGE_ID;
		},
		load(id) {
			if (id !== RESOLVED_SHARED_REACT_COMMONJS_BRIDGE_ID) return;
			return `import * as React from "react";
export * from "react";
export default React;
`;
		},
	};
}

function createPackagePlugin(options: PiSquarePluginPackageOptions): Plugin {
	let rootDir = "";
	let distDir = "";
	let buildFailed = false;

	return {
		name: "pi-square-plugin-package",
		apply: "build",
		buildStart() {
			buildFailed = false;
		},
		buildEnd(error) {
			buildFailed = error !== undefined;
		},
		configResolved(config) {
			rootDir = config.root;
			distDir = config.build.outDir;
		},
		async closeBundle() {
			if (options.enabled === false || buildFailed) {
				return;
			}
			const result = await createPiSquarePluginPackage({
				...options,
				rootDir,
				distDir,
			});
			console.log(`[pi-square-plugin-vite] Wrote ${result.outputPath} with ${result.files.length} runtime files`);
		},
	};
}

function createPermissionContractPlugin(): Plugin {
	let rootDir = "";
	return {
		name: "pi-square-plugin-permission-contract",
		apply: "build",
		configResolved(config) {
			rootDir = config.root;
		},
		async generateBundle(_outputOptions, bundle) {
			const manifest = parsePluginManifest(
				JSON.parse(await readFile(resolve(rootDir, "plugin.json"), "utf8")) as unknown,
			);
			assertPluginPermissionContract(
				manifest,
				Object.values(bundle).flatMap((output) =>
					output.type === "chunk" ? [{ fileName: output.fileName, code: output.code }] : [],
				),
			);
		},
	};
}

export function piSquarePluginFederation(options: PiSquarePluginFederationOptions): PluginOption[] {
	const packageOptions = typeof options.package === "object" ? options.package : {};
	const entry = options.entry ?? "./src/index.tsx";
	const devServer = isPiSquarePluginDevServer();
	const plugins: PluginOption[] = [
		createPluginBuildWarningFilter(),
		createHostThemeBridgePlugin(),
		createPluginLoggerBindingPlugin(),
		...(devServer ? createPiSquarePluginDevPlugins(entry) : []),
		createBuildDefaultsPlugin(entry, options),
		createSharedReactCommonJsBridgePlugin(),
		...federation({
			...createPiSquarePluginFederationConfig(options),
			exposes: {
				[options.expose ?? "./plugin"]: devServer ? PI_SQUARE_PLUGIN_DEV_ENTRY_ID : entry,
			},
		}),
		createPluginStyleScopePlugin(),
		createPermissionContractPlugin(),
	];
	// 兼容旧宿主的 build-watch 流程：增量构建时不重复打 zip。
	if (options.package !== false && process.env.PI_SQUARE_PLUGIN_DEV_WATCH !== "1") {
		plugins.push(createPackagePlugin(packageOptions));
	}
	return plugins;
}
