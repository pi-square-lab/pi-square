import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BrowserProfileRegistry } from "./browser-profile-registry.js";

const directories: string[] = [];

afterEach(async () => {
	for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

describe("BrowserProfileRegistry", () => {
	it("创建默认档案不复制旧浏览器登录状态，关闭后仅保留本产品档案", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-square-browser-profile-test-"));
		directories.push(root);
		const legacy = join(root, "legacy");
		await mkdir(legacy, { recursive: true });
		await writeFile(join(legacy, "cookie-state"), "signed-in", "utf8");
		const options = { baseDirectory: join(root, "new"), legacyBrowserPluginProfile: legacy };
		const registry = new BrowserProfileRegistry(options);
		const resources = await registry.prepareSession({
			namespace: "browser",
			sessionId: "session-1",
			source: "managed",
			profile: { type: "persistent", id: "default" },
			headed: true,
		});
		await expect(readFile(join(resources.profilePath!, "cookie-state"))).rejects.toMatchObject({ code: "ENOENT" });
		await registry.releaseSession(resources);
		expect(await readFile(join(legacy, "cookie-state"), "utf8")).toBe("signed-in");
	});

	it("never overwrites an existing target profile", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-square-browser-profile-test-"));
		directories.push(root);
		const registry = new BrowserProfileRegistry({ baseDirectory: join(root, "new") });
		const first = await registry.prepareSession({
			namespace: "browser",
			sessionId: "session-1",
			source: "managed",
			profile: { type: "persistent", id: "default" },
			headed: true,
		});
		await writeFile(join(first.profilePath!, "state"), "current", "utf8");
		await registry.prepareSession({
			namespace: "browser",
			sessionId: "session-2",
			source: "managed",
			profile: { type: "persistent", id: "default" },
			headed: true,
		});
		expect(await readFile(join(first.profilePath!, "state"), "utf8")).toBe("current");
	});

	it("lists only host sessions that reference the requested persistent profile", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-square-browser-profile-test-"));
		directories.push(root);
		const registry = new BrowserProfileRegistry({ baseDirectory: root });
		const matchingId = "pi-square-11111111-1111-4111-8111-111111111111";
		const otherId = "pi-square-22222222-2222-4222-8222-222222222222";
		await registry.prepareSession({
			namespace: "browser",
			sessionId: matchingId,
			source: "managed",
			profile: { type: "persistent", id: "brand-a" },
			headed: true,
		});
		await registry.prepareSession({
			namespace: "browser",
			sessionId: otherId,
			source: "managed",
			profile: { type: "persistent", id: "brand-b" },
			headed: true,
		});

		const sessions = await registry.listPersistentProfileSessions({ namespace: "browser", profileId: "brand-a" });

		expect(sessions.map(({ sessionId }) => sessionId)).toEqual([matchingId]);
	});
});
