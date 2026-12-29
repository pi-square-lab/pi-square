import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	parseDebContents,
	parseDebFields,
	parseRpmFields,
	readExpectedVersion,
	verifyLinuxPackageInspection,
} from "./verify-linux-packages.mjs";

const paths = [
	"/opt/pi-square/pi-square",
	"/opt/pi-square/resources/package-type",
	"/usr/share/applications/pi-square.desktop",
	"/usr/share/icons/hicolor/512x512/apps/pi-square.png",
];
const expectedVersion = "1.2.3";
const deb = { name: "pi-square", version: expectedVersion, arch: "amd64", paths };
const rpm = { name: "pi-square", version: expectedVersion, arch: "x86_64", paths };

test("Linux package inspection accepts matching Debian and RPM packages", () => {
	assert.doesNotThrow(() => verifyLinuxPackageInspection({ expectedVersion, deb, rpm }));
});

test("Linux package inspection rejects a wrong Debian version", () => {
	assert.throws(
		() => verifyLinuxPackageInspection({ expectedVersion, deb: { ...deb, version: "1.2.2" }, rpm }),
		/Debian version 1\.2\.2 does not match 1\.2\.3/,
	);
});

test("Linux package inspection rejects a Debian package without its application binary", () => {
	const incompleteDeb = { ...deb, paths: paths.filter((path) => path !== paths[0]) };
	assert.throws(() => verifyLinuxPackageInspection({ expectedVersion, deb: incompleteDeb, rpm }), {
		message: `[verify-linux-packages] Debian package is missing ${paths[0]}`,
	});
});

for (const [requiredName, wrongCase, expectedError] of [
	["pi-square.desktop", "PI-SQUARE.desktop", /RPM package is missing \/usr\/share\/applications\/pi-square\.desktop/],
	["pi-square.png", "PI-SQUARE.png", /RPM package has no pi-square hicolor icon/],
]) {
	test(`Linux package inspection rejects an RPM with ${wrongCase} instead of ${requiredName}`, () => {
		const renamedRpm = { ...rpm, paths: paths.map((path) => path.replace(requiredName, wrongCase)) };
		assert.throws(() => verifyLinuxPackageInspection({ expectedVersion, deb, rpm: renamedRpm }), expectedError);
	});
}

test("package command output parsers normalize Debian and RPM metadata", () => {
	assert.deepEqual(
		parseDebFields("Package: pi-square\nVersion: 1.2.3\nArchitecture: amd64\nDescription: pi-square\n"),
		{ name: "pi-square", version: "1.2.3", arch: "amd64" },
	);
	assert.deepEqual(parseRpmFields("pi-square\n1.2.3\nx86_64\n"), {
		name: "pi-square",
		version: "1.2.3",
		arch: "x86_64",
	});
	assert.deepEqual(
		parseDebContents(
			"-rwxr-xr-x root/root 123 2026-01-01 00:00 ./opt/pi-square/pi-square\n" +
				"lrwxrwxrwx root/root 0 2026-01-01 00:00 ./usr/bin/pi-square -> /opt/pi-square/pi-square\n",
		),
		["/opt/pi-square/pi-square", "/usr/bin/pi-square"],
	);
});

test("native package verification uses the release manifest version", async () => {
	const releaseDir = await mkdtemp(join(tmpdir(), "pi-square-linux-packages-"));
	try {
		await writeFile(join(releaseDir, "latest-linux.yml"), "version: 9.8.7\n");
		assert.equal(await readExpectedVersion(releaseDir), "9.8.7");
	} finally {
		await rm(releaseDir, { recursive: true, force: true });
	}
});
