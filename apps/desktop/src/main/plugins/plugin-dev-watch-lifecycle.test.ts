import { expect, it, vi } from "vitest";
import { startPluginDevWatch, stopAllPluginDevWatches, stopPluginDevWatch } from "./plugin-dev-watch.js";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawn }));

it("历史热链请求不能为同名内置插件创建或重启子进程", async () => {
	for (const id of ["image-gen", "untrusted"]) {
		await expect(startPluginDevWatch(id, import.meta.dirname)).rejects.toThrow(/bundled/);
		stopPluginDevWatch(id);
	}
	stopAllPluginDevWatches();
	expect(spawn).not.toHaveBeenCalled();
});
