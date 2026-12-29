export const LINUX_RELEASE_TARGETS = Object.freeze(["AppImage", "deb", "rpm"]);

export const LINUX_RELEASE_EXTENSIONS = Object.freeze([".AppImage", ".deb", ".rpm"]);

export const LINUX_PACKAGE_METADATA = Object.freeze({
	author: Object.freeze({
		name: "pi-square",
		email: "pi-square-lab@users.noreply.github.com",
	}),
	homepage: "https://github.com/pi-square-lab/pi-square",
	license: "Apache-2.0",
	maintainer: "pi-square <pi-square-lab@users.noreply.github.com>",
	vendor: "pi-square",
});
