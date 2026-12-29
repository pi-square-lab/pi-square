import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { nodeRuntimeHostPathServices } from "./runtime-host-services.js";

describe("Node RuntimeHost services", () => {
	const temporaryRoots: string[] = [];

	afterEach(async () => {
		for (const root of temporaryRoots.splice(0)) await rm(root, { recursive: true, force: true });
	});

	it("normalizes paths and creates nested working directories", async () => {
		const root = await createTemporaryRoot();
		const nested = join(root, "workspace", "nested");

		await nodeRuntimeHostPathServices.ensureDirectory(nested);

		expect(nodeRuntimeHostPathServices.normalize(nested)).toBe(resolve(nested));
		expect((await stat(nested)).isDirectory()).toBe(true);
	});

	async function createTemporaryRoot(): Promise<string> {
		const root = await mkdtemp(join(tmpdir(), "pi-square-runtime-host-services-"));
		temporaryRoots.push(root);
		return root;
	}
});
