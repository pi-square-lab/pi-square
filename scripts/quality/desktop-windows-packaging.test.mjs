import { execFile } from "node:child_process";
import { join } from "node:path";
import { expect, it } from "vitest";

const PACKAGING_TEST_TIMEOUT_MS = 120_000;

function runNodePackagingTests() {
	return new Promise((resolve, reject) => {
		execFile(
			process.execPath,
			[
				"--test",
				"scripts/build-inno-installer.node-test.mjs",
				"scripts/inno-budget.node-test.mjs",
				"scripts/verify-windows-packages.node-test.mjs",
				"scripts/windows-executable-branding.node-test.mjs",
				"scripts/windows-version-layout.node-test.mjs",
				"scripts/windows-sandbox-packaging.test.mjs",
				"scripts/windows-sandbox-qa.node-test.mjs",
				"scripts/verify-inno-qa.node-test.mjs",
			],
			{
				cwd: join(import.meta.dirname, "../../apps/desktop"),
				encoding: "utf8",
				timeout: PACKAGING_TEST_TIMEOUT_MS,
			},
			(error, stdout, stderr) => {
				if (error && typeof error.code !== "number") {
					reject(error);
					return;
				}
				resolve({
					status: error ? error.code : 0,
					stdout,
					stderr,
				});
			},
		);
	});
}

it(
	"验证独立 Windows QA 外壳、合成载荷、安装目录保护及品牌资源",
	async () => {
		// 冷缓存下编译无第三方依赖的 Go 外壳和假载荷也可能超过默认超时。
		const result = await runNodePackagingTests();
		expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
	},
	PACKAGING_TEST_TIMEOUT_MS,
);
