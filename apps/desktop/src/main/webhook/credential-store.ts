import { channelCredentials } from "../credentials/channel-credentials.js";
import type { WebhookEndpointSecret } from "./types.js";

export type WebhookCredentialsMap = Record<string, WebhookEndpointSecret>;
const store = channelCredentials("webhook");

export function defaultWebhookCredentialsPath(): string {
	return store.path;
}

export function loadWebhookCredentials(): WebhookCredentialsMap {
	const parsed = store.read();
	const out: WebhookCredentialsMap = Object.create(null);
	for (const [id, raw] of Object.entries(parsed)) {
		if (!raw || typeof raw !== "object") continue;
		const url = (raw as { webhookUrl?: unknown }).webhookUrl;
		if (typeof url !== "string" || !url) continue;
		const signSecretValue = (raw as { signSecret?: unknown }).signSecret;
		out[id] = {
			webhookUrl: url,
			signSecret: typeof signSecretValue === "string" && signSecretValue ? signSecretValue : undefined,
		};
	}
	return out;
}

export function saveWebhookCredentials(map: WebhookCredentialsMap): void {
	store.write(map);
}

/**
 * Best-effort URL mask: keep protocol + host, drop the path/query, suffix
 * with the last 4 chars of the original URL so the user can confirm which
 * endpoint a row represents without leaking the token.
 */
export function maskWebhookUrl(url: string): string {
	try {
		const u = new URL(url);
		const tail = url.slice(-4);
		return `${u.protocol}//${u.host}/…${tail}`;
	} catch {
		const tail = url.slice(-4);
		return `…${tail}`;
	}
}
