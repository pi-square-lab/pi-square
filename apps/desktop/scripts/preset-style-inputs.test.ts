import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import { build } from "vite";
import { expect, it } from "vitest";

const plugins = resolve(import.meta.dirname, "../../../packages/plugins");
const tenants = JSON.parse(await readFile(join(plugins, "tenants.json"), "utf8"));
const production: string[] = tenants.profiles.production[tenants.default];
const styled = production.filter((id) => {
	const manifest = JSON.parse(readFileSync(join(plugins, "presets", id, "plugin.json"), "utf8"));
	return manifest.styles?.includes("dist/style.css");
});

it.each(styled)("%s isolates Tailwind from installed packages and prior builds without relying on Git", async (id) => {
	const preset = join(plugins, "presets", id);
	const css = await readFile(join(preset, "src/style.css"), "utf8");
	const root = await mkdtemp(join(preset, ".tmp-css-"));
	try {
		// 在隔离目录显式放行测试样本，确保不是外层 .gitignore 令断言误通过。
		await writeFile(join(root, ".gitignore"), "!node_modules/\n!dist/\n!release/\n");
		for (const [dir, value] of [
			["src", "91301"], ["dist", "91302"], ["release", "91303"], ["node_modules/example", "91304"],
		]) {
			await mkdir(join(root, dir), { recursive: true });
			await writeFile(join(root, dir, "sample.ts"), `export const token = 'z-[${value}]';`);
		}
		const entry = join(root, "src/style.css");
		await writeFile(entry, css);
		const result = await build({
			configFile: false, root, logLevel: "error", plugins: [tailwindcss()],
			build: { write: false, cssMinify: false, rolldownOptions: { input: entry } },
		});
		const output = (Array.isArray(result) ? result : [result]).flatMap(item => "output" in item ? item.output : []);
		const styles = output.map((item) =>
			item.type === "asset" && item.fileName.endsWith(".css") ? String(item.source) : "",
		).join("");
		expect(styles).toMatch(/z-index:\s*91301/);
		expect(styles.match(/z-index:\s*9130[234]/g)).toBeNull();
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 3 });
	}
});
