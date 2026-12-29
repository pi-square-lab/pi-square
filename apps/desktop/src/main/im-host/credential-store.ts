import { channelCredentials } from "../credentials/channel-credentials.js";

export interface ImCredentials {
	feishu?: {
		appSecret: string;
		verificationToken?: string;
		encryptKey?: string;
	};
	telegram?: {
		botToken: string;
	};
	slack?: {
		botToken: string;
		appToken: string;
	};
	discord?: {
		botToken: string;
	};
	// signal / whatsapp / imessage carry no secrets: signal's daemon owns
	// its own credentials (endpoint/account are non-secret and live in
	// config-store), whatsapp's session is sidecar-owned via QR pairing,
	// and imessage is gated by macOS permissions only.
}

const store = channelCredentials("im");

export function loadCredentials(): ImCredentials {
	return store.read() as ImCredentials;
}

export function saveCredentials(creds: ImCredentials): { mode: "plaintext" } {
	store.write(creds);
	return { mode: "plaintext" };
}

export function defaultCredentialsPath(): string {
	return store.path;
}
