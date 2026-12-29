export function resolveMacReleaseTargets() {
	return ["dmg", "zip"];
}

export function resolveMacPackagingConfig(macSigning, updateConfig) {
	if (macSigning.mode !== "unsigned" || macSigning.notarize || updateConfig !== null) {
		throw new Error("Only unsigned pi-square QA packages without an update channel are authorized");
	}
	return {
		includeRepairHelper: false,
		publish: null,
		mac: {
			minimumSystemVersion: "13.0.0",
			target: resolveMacReleaseTargets(),
			identity: null,
			notarize: false,
			hardenedRuntime: false,
		},
		dmg: {
			writeUpdateInfo: false,
			contents: [
				{ x: 180, y: 200, type: "file" },
				{ x: 480, y: 200, type: "link", path: "/Applications" },
			],
		},
	};
}
