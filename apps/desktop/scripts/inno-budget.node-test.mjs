import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { innoInstallBudget, writeInnoVerificationManifest } from "./build-inno-installer.mjs";

const MiB = 1024 * 1024;

async function fixture(t) {
	const sourceDir = await mkdtemp(join(tmpdir(), "inno-budget-"));
	t.after(() => rm(sourceDir, { recursive: true, force: true }));
	await writeFile(join(sourceDir, "pi-square.exe"), "exe");
	await writeFile(join(sourceDir, "current.json"), "{}");
	return sourceDir;
}

test("按同一次清单和根文件计算安装预算，保留原有清单格式和 UTF-16 路径长度", async (t) => {
	const root = await fixture(t);
	const version = "0.1.14";
	const tree = join(root, "versions", version);
	const resource = "resources/中文 文件夹/插件📁.js";
	await mkdir(join(tree, "resources", "中文 文件夹"), { recursive: true });
	await writeFile(join(tree, "pi-square.exe"), "exe");
	await writeFile(join(tree, resource), Buffer.alloc(MiB - 8));
	const output = join(root, "installer.files.json");
	const manifest = await writeInnoVerificationManifest(tree, output, version);
	assert.deepEqual(manifest, {
		version,
		files: [
			{ path: "pi-square.exe", size: 3 },
			{ path: resource, size: MiB - 8 },
		],
	});
	assert.deepEqual(JSON.parse(await readFile(output, "utf8")), manifest);
	const maxRelativePath = `versions/${version}/${resource}`.length;
	assert.deepEqual(await innoInstallBudget(root, manifest), { maxRelativePath, requiredMiB: 65 });
	// 改变任一根文件都必须向上进位；不能只依赖版本目录的字节总量。
	for (const [name, original] of [
		["pi-square.exe", "exe"],
		["current.json", "{}"],
	]) {
		await writeFile(join(root, name), `${original}\n`);
		assert.deepEqual(await innoInstallBudget(root, manifest), { maxRelativePath, requiredMiB: 66 });
		await writeFile(join(root, name), original);
	}
});

test("小型清单仍计入卸载器和两份快捷方式副本，大于 4 GiB 的总量不截断", async (t) => {
	const root = await fixture(t);
	const manifest = { version: "1.0.0", files: [{ path: "x", size: 4096 * MiB }] };
	assert.deepEqual(await innoInstallBudget(root, manifest), {
		maxRelativePath: "uninstall-inno/start-menu.lnk".length,
		requiredMiB: 4161,
	});
});

test("拒绝清单长度溢出或异常的根文件，不产生失真的预算", async (t) => {
	const root = await fixture(t);
	const budget = (size) => innoInstallBudget(root, { version: "1.2.3", files: [{ path: "pi-square.exe", size }] });
	for (const size of [-1, 1.5, Number.MAX_SAFE_INTEGER, Number.NaN]) {
		await assert.rejects(budget(size), /budget/);
	}
	const pointer = join(root, "current.json");
	await link(pointer, join(root, "alias"));
	await assert.rejects(budget(1), /current\.json/);
	await rm(pointer);
	await assert.rejects(budget(1), { code: "ENOENT" });
});
