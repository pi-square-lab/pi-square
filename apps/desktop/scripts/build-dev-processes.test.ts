import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";

it("受管运行时的包定义和构建输出变化都使主进程缓存失效，外置包除外", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-square-dev-build-"));
	onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	const desktop = join(root, "apps/desktop");
	function put(path: string, text: string) {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, text);
	}
	// 仅替代实际编译命令。输入发现、指纹计算、缓存发布和命中均由生产入口执行。
	put(join(root, "scripts/quality/lib.mjs"), `export function resolvePnpmCommand([, script]) {
		return { command: process.execPath, args: ["scripts/output.mjs", script.slice(6)] };
	}`);
	put(join(desktop, "scripts/output.mjs"), `import { mkdirSync, appendFileSync } from "node:fs";
		const dir = "dist/" + (process.argv[2] || "git-ssh");
		mkdirSync(dir, { recursive: true });
		appendFileSync(dir + "/output", "built\\n");`);
	put(join(desktop, "scripts/build-git-ssh.mjs"), 'import "./output.mjs";');
	const script = join(desktop, "scripts/build-dev-processes.mjs");
	copyFileSync(new URL("./build-dev-processes.mjs", import.meta.url), script);
	function build() {
		execFileSync(process.execPath, [script], { cwd: desktop, env: { SystemRoot: process.env.SystemRoot } });
		return readFileSync(join(desktop, "dist/main/output"), "utf8");
	}
	const packages = join(root, "packages");
	mkdirSync(packages);
	let expected = "built\n";
	expect(build()).toBe(expected);
	put(join(packages, "runtime-core/dist/index.js"), "external");
	expect(build()).toBe(expected);
	for (const name of ["runtime-desktop", "runtime-node", "runtime-pi-durable"]) {
		put(join(packages, name, "package.json"), "{}");
		expected += "built\n";
		expect(build()).toBe(expected);
		put(join(packages, name, "dist/index.js"), "export {};");
		expected += "built\n";
		expect(build()).toBe(expected);
	}
	expect(build()).toBe(expected);
}, 20_000);
