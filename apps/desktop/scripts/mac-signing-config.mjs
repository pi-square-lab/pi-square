export const MAC_SIGNING_ENV_KEYS = [
	"CSC_LINK", "CSC_NAME", "CSC_KEY_PASSWORD", "APPLE_TEAM_ID", "APPLE_ID",
	"APPLE_APP_SPECIFIC_PASSWORD", "APPLE_API_KEY", "APPLE_API_KEY_ID", "APPLE_API_ISSUER",
];

export function hasMacSigningEnvironment(env = process.env) {
	return MAC_SIGNING_ENV_KEYS.some((key) => env[key]?.trim());
}

// 不从旧产品或构建机继承签名授权，包括 Apple ad-hoc、Windows 证书与云签名。
export function resolveMacSigningConfig(env = process.env) {
	for (const key of Object.keys(env)) {
		if (!/^(?:(?:WIN_)?CSC_|APPLE_|AZURE_TRUSTED_SIGNING_|PI_SQUARE_(?:MAC_SIGNING|WIN_SIGNING|SIGNING|SKIP_NOTARIZE|REQUIRE_MAC_SIGNATURE))/i.test(key)) continue;
		if (!env[key]?.trim()) continue;
		if (key === "CSC_IDENTITY_AUTO_DISCOVERY" && env[key] === "false") continue;
		if (["PI_SQUARE_SKIP_NOTARIZE", "PI_SQUARE_REQUIRE_MAC_SIGNATURE"].includes(key) && env[key] === "0") continue;
		throw new Error("pi-square signing is not authorized; only unsigned QA builds are supported");
	}
	return { mode: "unsigned", notarize: false };
}
