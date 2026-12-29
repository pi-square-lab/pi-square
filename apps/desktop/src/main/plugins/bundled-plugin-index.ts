import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const BUNDLED_PLUGIN_INDEX = "system-plugins.index.json";
export type BundledPluginFiles = Readonly<Record<string, string>>;

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkId(id: string) {
	if (!/^[a-z0-9][a-z0-9_-]*$/.test(id)) throw new Error("Invalid bundled plugin id");
}

export function resourceSegments(path: string) {
	const parts = path.split("/");
	if (parts.some((part) => !part || part === "." || part === ".." || /[\\:\0]|[. ]$/.test(part)))
		throw new Error("Invalid bundled plugin resource path");
	return parts;
}

function directory(path: string) {
	if (!lstatSync(path).isDirectory()) throw new Error("Invalid bundled plugin directory");
	return path;
}

function fileBytes(path: string) {
	const info = lstatSync(path);
	if (!info.isFile() || info.nlink !== 1) throw new Error("Invalid bundled plugin file");
	return readFileSync(path);
}

function digest(data: Buffer) {
	return createHash("sha256").update(data).digest("hex");
}

// 仅在打包阶段使用；运行时从应用自身读取索引，不能从插件目录推断安装集。
export function writeBundledPluginIndex(targetDir: string, ids: Iterable<string>): void {
	const plugins: Record<string, Record<string, string>> = Object.create(null);
	for (const id of ids) {
		checkId(id);
		const root = directory(join(directory(targetDir), id));
		const files: Record<string, string> = Object.create(null);
		function visit(prefix: string) {
			for (const name of readdirSync(join(root, prefix)).sort()) {
				const relative = `${prefix}${name}`;
				const path = join(root, ...resourceSegments(relative));
				if (lstatSync(path).isDirectory()) visit(`${relative}/`);
				else files[relative] = digest(fileBytes(path));
			}
		}
		visit("");
		if (!files["plugin.json"] || plugins[id]) throw new Error(`Invalid bundled plugin: ${id}`);
		plugins[id] = files;
	}
	writeFileSync(
		join(dirname(targetDir), BUNDLED_PLUGIN_INDEX),
		JSON.stringify({ product: "pi-square", version: 1, plugins }),
	);
}

export function readBundledPluginIndex(path: string): Map<string, BundledPluginFiles> {
	directory(dirname(path));
	const value: unknown = JSON.parse(fileBytes(path).toString("utf8"));
	if (!record(value) || value.product !== "pi-square" || value.version !== 1 || !record(value.plugins))
		throw new Error("Invalid bundled plugin index");
	const plugins = new Map<string, BundledPluginFiles>();
	for (const [id, files] of Object.entries(value.plugins)) {
		checkId(id);
		if (!record(files) || !Object.hasOwn(files, "plugin.json")) throw new Error("Missing bundled plugin manifest");
		const validated: Record<string, string> = Object.create(null);
		for (const [file, hash] of Object.entries(files)) {
			resourceSegments(file);
			if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) throw new Error("Invalid bundled plugin digest");
			validated[file] = hash;
		}
		plugins.set(id, validated);
	}
	return plugins;
}

// 仅探测索引列出的项目。目录资源（Skill、预设等）会由下游自行枚举，故不接受附加文件。
export function verifyBundle(root: string, files: BundledPluginFiles): Buffer {
	directory(dirname(root));
	let manifest: Buffer | undefined;
	let count = 0;
	function verify(prefix: string) {
		const base = directory(join(root, prefix));
		for (const name of readdirSync(base)) {
			const relative = `${prefix}${name}`;
			if (Object.hasOwn(files, relative)) {
				const bytes = fileBytes(join(base, name));
				if (digest(bytes) !== files[relative]) throw new Error("Bundled plugin integrity mismatch");
				if (relative === "plugin.json") manifest = bytes;
				count++;
			} else if (Object.keys(files).some((file) => file.startsWith(`${relative}/`))) verify(`${relative}/`);
			else throw new Error("Unlisted bundled plugin resource");
		}
	}
	verify("");
	if (!manifest || count !== Object.keys(files).length) throw new Error("Incomplete bundled plugin");
	return manifest;
}

export function readBundledResource(root: string, relative: string, files: BundledPluginFiles) {
	if (!Object.hasOwn(files, relative)) throw new Error("Unknown bundled plugin resource");
	directory(dirname(root));
	let dir = directory(root);
	const parts = resourceSegments(relative);
	for (const part of parts.slice(0, -1)) dir = directory(join(dir, part));
	const path = join(dir, parts[parts.length - 1]);
	const bytes = fileBytes(path);
	if (digest(bytes) !== files[relative]) throw new Error("Bundled plugin integrity mismatch");
	return { path, bytes };
}
