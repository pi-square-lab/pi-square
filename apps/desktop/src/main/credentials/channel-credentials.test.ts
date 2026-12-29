import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";

async function fixture() {
	const home = mkdtempSync(join(tmpdir(), "pi-square-channels-"));
	vi.stubEnv("PI_SQUARE_HOME", home);
	vi.resetModules();
	onTestFinished(() => {
		vi.unstubAllEnvs();
		vi.resetModules();
		rmSync(home, { recursive: true, force: true });
	});
	const im = await import("../im-host/credential-store.js");
	const webhook = await import("../webhook/credential-store.js");
	return { home, im, webhook };
}

it("IM 和 Webhook 不导入旧平面凭据，同根重开不串用", async () => {
	const { home, im, webhook } = await fixture();
	const old = join(home, "desktop-app");
	mkdirSync(old, { recursive: true });
	const stale = join(old, "im-credentials.json");
	const original = JSON.stringify({ telegram: { botToken: "old-fixture" } });
	writeFileSync(stale, original);
	writeFileSync(join(old, "webhook-credentials.json"), JSON.stringify({ old: { webhookUrl: "https://old.invalid" } }));
	expect(im.loadCredentials()).toEqual({});
	expect(webhook.loadWebhookCredentials()).toEqual({});
	const current = { telegram: { botToken: "fixture" } };
	const hooks = { notify: { webhookUrl: "https://example.invalid" } };
	im.saveCredentials(current);
	webhook.saveWebhookCredentials(hooks);
	vi.resetModules();
	expect((await import("../im-host/credential-store.js")).loadCredentials()).toEqual(current);
	expect((await import("../webhook/credential-store.js")).loadWebhookCredentials()).toEqual(hooks);
	expect(readFileSync(stale, "utf8")).toBe(original);
	copyFileSync(im.defaultCredentialsPath(), webhook.defaultWebhookCredentialsPath());
	expect(() => webhook.loadWebhookCredentials()).toThrow(/identity/);
	expect(() => webhook.saveWebhookCredentials({})).toThrow(/identity/);
});

it("渠道目录是链接时拒绝读取和覆盖", async () => {
	const { home, im, webhook } = await fixture();
	const old = join(home, ".tengen");
	mkdirSync(old);
	const alias = dirname(im.defaultCredentialsPath());
	mkdirSync(dirname(alias), { recursive: true });
	symlinkSync(old, alias, "junction");
	expect(() => im.loadCredentials()).toThrow(/link/);
	expect(() => webhook.saveWebhookCredentials({})).toThrow(/link/);
});
