import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { defaultCodingToolArchiveOperations, detectSupportedImageMimeTypeFromBuffer } from "../src/coding/index.js";
import { createNodeDynamicModuleLoader } from "../src/host/index.js";

const loaded = vi.hoisted(() => new Set<string>());
vi.mock("@mariozechner/jiti", async (original) => {
	loaded.add("jiti");
	return original();
});
vi.mock("file-type", async (original) => {
	loaded.add("file-type");
	return original();
});
vi.mock("extract-zip", async (original) => {
	loaded.add("extract-zip");
	return original();
});

it("loads optional tool dependencies only when the host uses the corresponding feature", async () => {
	// hoisted 探针覆盖入口导入；用例计时不包含 Vitest 首次转译整个宿主依赖图。
	const loader = createNodeDynamicModuleLoader(import.meta.url);
	expect([...loaded]).toEqual([]);
	const dir = await mkdtemp(join(tmpdir(), "runtime-host-load-"));
	try {
		const extension = join(dir, "sample.ts");
		await writeFile(extension, "const value: number = 42; export default value;");
		await expect(loader.importDefault(extension)).resolves.toBe(42);
		expect([...loaded]).toEqual(["jiti"]);
		await expect(detectSupportedImageMimeTypeFromBuffer(Buffer.from("GIF89a"))).resolves.toBe("image/gif");
		expect([...loaded]).toEqual(["jiti", "file-type"]);
		// ZIP 空目录结束记录，不使用外部下载或平台解压命令。
		const zip = join(dir, "empty.zip");
		await writeFile(zip, Buffer.concat([Buffer.from("504b0506", "hex"), Buffer.alloc(18)]));
		await defaultCodingToolArchiveOperations.extractZip(zip, dir);
		expect((await readdir(dir)).sort()).toEqual(["empty.zip", "sample.ts"]);
		expect([...loaded]).toEqual(["jiti", "file-type", "extract-zip"]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
