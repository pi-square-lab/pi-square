import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { expect, it, vi } from "vitest";
import { startConfiguredPluginDevWatches } from "./plugin-dev-bootstrap.js";

it("不从环境变量发现同名预设、外置工程或旧开发目录", async () => {
	const read = vi.spyOn(fs, "readFile");
	syncBuiltinESMExports();
	try {
		const result = await startConfiguredPluginDevWatches(import.meta.dirname, {
			PI_SQUARE_PLUGIN_DEV: "image-gen,preview",
			PI_SQUARE_PLUGIN_DEV_ROOTS: ".tengen/plugins",
		});
		expect(result).toEqual({ ready: [], failures: [] });
		expect(read).not.toHaveBeenCalled();
	} finally {
		vi.restoreAllMocks();
		syncBuiltinESMExports();
	}
});
