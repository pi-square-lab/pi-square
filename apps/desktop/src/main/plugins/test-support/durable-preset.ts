import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { PluginContext } from "@pi-square-lab/plugin-sdk";
import { parsePluginManifest } from "@pi-square-lab/plugin-sdk/manifest";
import ts from "@typescript/typescript6";
import AdmZip from "adm-zip";
import { build, createServer, type Plugin } from "vite";
import { writeBundledPluginIndex } from "../bundled-plugin-index.js";
import { discoverSystemPlugins } from "../plugin-catalog.js";
import { activate } from "./durable-plugin-bridge.js";

// 只接受 preset 原本公开到 ./plugin 的静态入口，不猜目录结构或引入其它包的内部实现。
async function publicEntry(root: string, remoteName: string) {
	const file = join(root, "vite.config.ts");
	const config = ts.createSourceFile(file, await readFile(file, "utf8"), ts.ScriptTarget.Latest);
	const entries: string[] = [];
	function visit(node: ts.Node) {
		if (
			ts.isCallExpression(node) &&
			ts.isIdentifier(node.expression) &&
			node.expression.text === "piSquarePluginFederation"
		) {
			const options = node.arguments[0];
			if (!ts.isObjectLiteralExpression(options)) throw new Error("Expected static federation options");
			const fields = new Map<string, string>();
			for (const p of options.properties) {
				if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && ts.isStringLiteral(p.initializer))
					fields.set(p.name.text, p.initializer.text);
			}
			const entry = fields.get("entry");
			if (fields.get("name") === remoteName && (fields.get("expose") ?? "./plugin") === "./plugin" && entry)
				entries.push(entry);
		}
		ts.forEachChild(node, visit);
	}
	visit(config);
	if (entries.length !== 1) throw new Error(`Expected one plugin entry for ${remoteName}`);
	return entries[0];
}

// 设计原包在 Stop 时按 ?raw 读取历史 runner；直接使用原配置的内存产物，不能依赖其它测试先构建。
async function historyRunner(root: string): Promise<Plugin> {
	const result = await build({
		root,
		configFile: join(root, "vite.runner.config.ts"),
		envFile: false,
		logLevel: "silent",
		build: { write: false },
	});
	const runner = (Array.isArray(result) ? result : [result])
		.flatMap((output) => ("output" in output ? output.output : []))
		.find((file) => file.fileName === "runner.mjs");
	if (runner?.type !== "chunk") throw new Error("Missing history runner");
	const key = "\0design-history-runner";
	return {
		name: "isolated-history-runner",
		enforce: "pre",
		resolveId: (source) => (source.endsWith("/history-runner/dist/runner.mjs?raw") ? key : undefined),
		load: (id) => (id === key ? `export default ${JSON.stringify(runner.code)}` : undefined),
	};
}

type PresetId =
	| "pi-square-ui-design"
	| "image-gen"
	| "content-creation"
	| "remotion-renderer"
	| "preset-agent"
	| "pi-square-actions"
	| "git"
	| "browser"
	| "scripts"
	| "prompt-optimizer"
	| "open-in-app"
	| "media-viewer"
	| "office-viewer"
	| "svg-viewer";

export async function preparePreset(id: PresetId) {
	const root = resolve(import.meta.dirname, "../../../../../../packages/plugins/presets", id);
	const archive = new AdmZip();
	const bytes = await readFile(join(root, "plugin.json"));
	const manifest = parsePluginManifest(JSON.parse(bytes.toString()));
	const entry = await publicEntry(root, manifest.moduleFederation.remoteName);
	archive.addFile("plugin.json", bytes);
	// 替代浏览器远端资源；插件业务入口、Agent 声明、Prompt、Skill 均来自原包。
	archive.addFile(manifest.entry, Buffer.from("{}"));
	for (const style of manifest.styles ?? []) archive.addFile(style, Buffer.alloc(0));
	// 与打包器一致，只登记文件，避免把源码树内空的历史目录引入测试包。
	for (const dir of ["agent", "locales"]) {
		if (existsSync(join(root, dir)))
			archive.addLocalFolder(join(root, dir), dir, (name) => !name.endsWith("/") && !name.endsWith("\\"));
	}
	if (existsSync(join(root, "icon.png"))) archive.addLocalFile(join(root, "icon.png"));
	function stageSystem(directory: string) {
		if (manifest.id !== id) throw new Error("Unexpected bundled plugin identity");
		archive.extractAllTo(join(directory, id), false);
		writeBundledPluginIndex(directory, [id]);
	}
	const server = await createServer({
		root,
		configFile: false,
		envFile: false,
		logLevel: "silent",
		plugins: id === "pi-square-ui-design" ? [await historyRunner(root)] : [],
		// 共享 UI 的公开子入口仍是 TSX，不能交由 Node 作为外部 JS 模块直接加载。
		ssr: { noExternal: ["@pi-square-lab/ui", "@pi-square-lab/theme-ui"] },
		optimizeDeps: { noDiscovery: true },
		server: { middlewareMode: true, hmr: false, watch: null, ws: false },
	});
	try {
		const { default: definition } = await server.ssrLoadModule(entry);
		if (typeof definition?.activate !== "function") throw new Error(`Missing activation function: ${id}`);
		return {
			close: () => server.close(),
			definition,
			stageSystem,
			async activate(context: PluginContext) {
				const directory = join(process.resourcesPath, "system-plugins");
				async function retire() {
					await rm(join(directory, id), { recursive: true, force: true });
					writeBundledPluginIndex(directory, []);
					discoverSystemPlugins(true);
				}
				try {
					stageSystem(directory);
					const installed = discoverSystemPlugins(true).find((plugin) => plugin.id === id);
					if (!installed?.enabled || installed.source !== "system" || installed.trustLevel !== "official")
						throw new Error(`Missing bundled plugin ${id}`);
					const cleanup = await activate(installed, definition, context);
					return async () => {
						try {
							await cleanup();
						} finally {
							await retire();
						}
					};
				} catch (error) {
					await retire();
					throw error;
				}
			},
		};
	} catch (error) {
		await server.close();
		throw new Error(`Cannot load preset ${id}`, { cause: error });
	}
}
