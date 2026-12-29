import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import type { RuntimeHostPathServices } from "@pi-square/runtime-core";

export const nodeRuntimeHostPathServices: RuntimeHostPathServices = {
	normalize: resolve,
	ensureDirectory: (path) => mkdir(path, { recursive: true }).then(() => undefined),
};
