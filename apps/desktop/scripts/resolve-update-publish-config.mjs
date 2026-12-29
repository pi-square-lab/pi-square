export function rejectUpdatePublishing() {
	throw new Error("pi-square update publishing is not authorized");
}

export function resolveUpdatePublishConfig(env = process.env) {
	for (const key of Object.keys(env)) {
		if (/^PI_SQUARE_(?:UPDATE_|E2E_UPDATE_|PUBLISH_)/i.test(key) && env[key]?.trim()) {
			rejectUpdatePublishing();
		}
	}
	// electron-builder 需要显式 null；undefined 仍会从 CI 或仓库信息推断发布源。
	return null;
}
