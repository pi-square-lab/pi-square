import assert from "node:assert/strict";
import test from "node:test";
import {
	createOpenSourceBuildEnvironment,
	validateDesktopBuildEnvironment,
} from "./desktop-build-environment.mjs";
import { resolveMacSigningConfig } from "./mac-signing-config.mjs";

const windowsEnv = {
	PI_SQUARE_VENDOR_PLATFORM: "win32-x64",
};

const openSourceEnv = createOpenSourceBuildEnvironment({
	PI_SQUARE_VENDOR_PLATFORM: "linux-x64",
});

test("accepts a Windows build without any feed", () => {
	const config = validateDesktopBuildEnvironment({ env: windowsEnv, platform: "win32", arch: "x64" });
	assert.equal(config.updateConfig, null);
	assert.deepEqual(config.platformTags, ["win32-x64"]);
});

test("creates deterministic open-source defaults while preserving fork coordinates", () => {
	const env = createOpenSourceBuildEnvironment({
		PI_SQUARE_SERVER_URL: "https://commercial.example.com",
		PI_SQUARE_UPDATE_GITHUB_OWNER: "example",
		PI_SQUARE_UPDATE_GITHUB_REPO: "example-desktop",
		PI_SQUARE_OPEN_MARKETPLACE_REPOSITORY: "example/marketplace",
	});
	assert.equal(env.PI_SQUARE_CLOUD_ENABLED, undefined);
	assert.equal(env.PI_SQUARE_SERVER_URL, "");
	assert.equal(env.PI_SQUARE_UPDATE_PROVIDER, undefined);
	assert.throws(() => validateDesktopBuildEnvironment({ env }), /not authorized/);
	assert.equal(env.PI_SQUARE_UPDATE_GITHUB_OWNER, "example");
	assert.equal(env.PI_SQUARE_OPEN_MARKETPLACE_REPOSITORY, "example/marketplace");
});

test("accepts an open-source Linux build", () => {
	const config = validateDesktopBuildEnvironment({ env: openSourceEnv, platform: "linux", arch: "x64" });
	assert.equal(config.updateConfig, null);
	assert.deepEqual(config.platformTags, ["linux-x64"]);
});

test("does not supply a hard-coded marketplace in open-source build environments", () => {
	assert.equal(createOpenSourceBuildEnvironment({}).PI_SQUARE_OPEN_MARKETPLACE_REPOSITORY, undefined);
	assert.equal(createOpenSourceBuildEnvironment({ PI_SQUARE_OPEN_MARKETPLACE_REPOSITORY: "" }).PI_SQUARE_OPEN_MARKETPLACE_REPOSITORY, "");
});

test("validates GitHub source overrides", () => {
	for (const env of [windowsEnv, openSourceEnv]) {
		assert.doesNotThrow(() => validateDesktopBuildEnvironment({ env: { ...env, PI_SQUARE_OPEN_MARKETPLACE_REPOSITORY: "example/catalog" } }));
		assert.throws(() => validateDesktopBuildEnvironment({ env: { ...env, PI_SQUARE_OPEN_MARKETPLACE_REPOSITORY: "https://invalid.example/catalog" } }), /PI_SQUARE_OPEN_MARKETPLACE_REPOSITORY/);
		assert.doesNotThrow(() => validateDesktopBuildEnvironment({ env: { ...env, PI_SQUARE_OPEN_MARKETPLACE_REPOSITORY: "" } }));
	}
});

test("rejects removed server urls and reports all independent problems", () => {
	assert.throws(
		() =>
			validateDesktopBuildEnvironment({
				env: {
					PI_SQUARE_SERVER_URL: "https://api.example.com/api/v1",
					PI_SQUARE_SHOW_UI_THEME: "yes",
					PI_SQUARE_VENDOR_PLATFORM: "win32-ia32",
				},
			}),
		(error) => {
			assert.match(error.message, /PI_SQUARE_SERVER_URL is no longer supported/);
			assert.match(error.message, /PI_SQUARE_SHOW_UI_THEME/);
			assert.match(error.message, /win32-ia32/);
			return true;
		},
	);
});

test("rejects server urls in any build", () => {
	for (const env of [windowsEnv, openSourceEnv]) {
		assert.throws(
			() => validateDesktopBuildEnvironment({ env: { ...env, PI_SQUARE_SERVER_URL: "https://api.example.com" } }),
			/PI_SQUARE_SERVER_URL is no longer supported/,
		);
		assert.throws(
			() => validateDesktopBuildEnvironment({ env: { ...env, PI_SQUARE_SITE_URL: "https://www.example.com" } }),
			/PI_SQUARE_SITE_URL is no longer supported/,
		);
	}
});

test("unsigned QA is the only accepted signing configuration, even with complete credentials", () => {
	assert.deepEqual(resolveMacSigningConfig({}), { mode: "unsigned", notarize: false });
	for (const env of [
		{ CSC_LINK: "do-not-print" }, { WIN_CSC_LINK: "do-not-print" }, { CSC_IDENTITY_AUTO_DISCOVERY: "true" },
		{ PI_SQUARE_MAC_SIGNING_MODE: "adhoc" }, { PI_SQUARE_REQUIRE_MAC_SIGNATURE: "1" },
		{ CSC_NAME: "Developer ID", APPLE_TEAM_ID: "team", APPLE_ID: "id", APPLE_APP_SPECIFIC_PASSWORD: "do-not-print" },
		{ PI_SQUARE_UPDATE_URL: "https://example.invalid" }, { PI_SQUARE_E2E_UPDATE_URL: "https://example.invalid" },
	]) {
		assert.throws(() => validateDesktopBuildEnvironment({ env }), (error) => {
			assert.match(error.message, /not authorized/);
			assert.doesNotMatch(error.message, /do-not-print/);
			return true;
		});
	}
});

test("rejects removed PostHog and Sentry settings without exposing values", () => {
	for (const key of ["PI_SQUARE_POSTHOG_KEY", "PI_SQUARE_SENTRY_DSN", "PI_SQUARE_SENTRY_AUTH_TOKEN"]) {
		assert.throws(
			() => validateDesktopBuildEnvironment({ env: { ...windowsEnv, [key]: "do-not-print" } }),
			(error) => {
				assert.match(error.message, new RegExp(`${key} is no longer supported`));
				assert.doesNotMatch(error.message, /do-not-print/);
				return true;
			},
		);
	}
});
