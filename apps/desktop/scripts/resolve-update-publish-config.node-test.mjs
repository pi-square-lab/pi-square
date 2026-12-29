import assert from "node:assert/strict";
import test from "node:test";
import { resolveUpdatePublishConfig } from "./resolve-update-publish-config.mjs";
import { main as promote } from "./promote-update-metadata-r2.mjs";
import { main as publish } from "./publish-update-artifacts-r2.mjs";

test("unsigned QA has no update source and cannot inherit the previous product feed", () => {
	assert.equal(resolveUpdatePublishConfig({}), null);
	assert.equal(resolveUpdatePublishConfig({ TENGEN_UPDATE_URL: "https://example.invalid/old" }), null);
	for (const key of ["PI_SQUARE_UPDATE_URL", "PI_SQUARE_UPDATE_PROVIDER", "PI_SQUARE_UPDATE_GITHUB_OWNER", "PI_SQUARE_E2E_UPDATE_URL"]) {
		assert.throws(() => resolveUpdatePublishConfig({ [key]: "override" }), /not authorized/);
	}
});

test("publish and promotion entrypoints refuse before accessing credentials or artifacts", async () => {
	await assert.rejects(() => publish(), /not authorized/);
	await assert.rejects(() => promote(), /not authorized/);
});
