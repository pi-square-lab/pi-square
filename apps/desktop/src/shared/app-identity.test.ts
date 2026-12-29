import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { APP_RUNTIME_NAME } from "./app-identity.js";

const packageRoot = join(import.meta.dirname, "..", "..");

function readPackageSource(relativePath: string): string {
	return readFileSync(join(packageRoot, relativePath), "utf8");
}

describe("app runtime name", () => {
	it("桌面图标资源、头像和文档站入口均指向现有的独立产品资源", () => {
		const icon = readPackageSource("build/icon.icon/icon.json");
		expect(icon).toContain('"image-name": "pi-square.png"');
		expect(readPackageSource("../docs-site/lib/site.ts")).toContain('logoPath: "/images/pi-square-app-icon.webp"');
		for (const asset of [
			"build/icon.icon/Assets/pi-square.png",
			"src/renderer/shared/assets/pi-square-avatar.webp",
			"../docs-site/public/images/pi-square-app-icon.webp",
		]) {
			const bytes = readFileSync(join(packageRoot, asset));
			expect(bytes.subarray(1, 4).toString() === "PNG" || bytes.subarray(8, 12).toString() === "WEBP", asset).toBe(
				true,
			);
		}
	});
	// 打包版的 app 名字来自 asar 内写入的 package.json，开发态由 entry.ts 覆盖。
	// 两者一旦分叉，safeStorage 就会在开发与打包环境派生出不同的主密钥，
	// 共享 ~/.pi-square 时表现为“API key 丢失”，且互相覆盖对方的密文。
	it("matches the name written into the packaged app package.json", () => {
		const preparePack = readPackageSource("scripts/prepare-pack.js");
		const appPkgName = /const appPkg = \{[^}]*?\bname:\s*"([^"]+)"/s.exec(preparePack)?.[1];
		expect(APP_RUNTIME_NAME).toBe("pi-square");
		expect(appPkgName).toBe(APP_RUNTIME_NAME);
	});

	it("is applied to app.name unconditionally in the main process", () => {
		const mainSource = readPackageSource("src/main/bootstrap/windows-coexist.ts");
		expect(mainSource).toContain("app.name = APP_RUNTIME_NAME;");
		// 早期实现只在开发态覆盖名字，正是环境间密钥分叉的成因。
		expect(mainSource).not.toMatch(/app\.name\s*=\s*"/);
	});
});
