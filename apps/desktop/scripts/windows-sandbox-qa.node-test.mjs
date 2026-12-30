import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import AdmZip from "adm-zip";
import { checkQaEnvironment } from "./run-inno-qa.mjs";
import { fetchArtifact } from "./windows-sandbox-artifact.mjs";
import { WINDOWS_SANDBOX_BINARY_NAMES as names } from "./windows-sandbox-packaging.mjs";
import { digest, prepareSandbox, readBundle, repository, verifyBundle } from "./windows-sandbox-qa.mjs";

test("Inno QA preflight rejects publishing, legacy environment and compiler fallback", () => {
	const env = {
		PI_SQUARE_BUILD_ENV: "test",
		PI_SQUARE_VENDOR_PLATFORM: "win32-x64",
		PI_SQUARE_INNO_SETUP_COMPILER: join(tmpdir(), "ISCC.exe"),
	};
	assert.doesNotThrow(() => checkQaEnvironment({ ...env, CSC_IDENTITY_AUTO_DISCOVERY: "false" }));
	for (const key of [
		"PI_SQUARE_BUILD_ENV",
		"PI_SQUARE_VENDOR_PLATFORM",
		"PI_SQUARE_INNO_SETUP_COMPILER",
		"PI_SQUARE_UPDATE_URL",
		"TENGEN_HOME",
		"GH_TOKEN",
		"WIN_CSC_LINK",
		"CSC_IDENTITY_AUTO_DISCOVERY",
	])
		assert.throws(() => checkQaEnvironment({ ...env, [key]: "unexpected" }), /inno-qa/);
});

function fixture(change = () => {}) {
	const zip = new AdmZip();
	const lock = {
		repository,
		version: "0.1.0",
		target: "x86_64-pc-windows-msvc",
		commit: "a".repeat(40),
		sourceTree: "b".repeat(40),
		rustc: "rustc 1.99.1 (58cf8f9c3 2026-10-13)",
	};
	const caps = {
		product: "pi-square",
		version: 1,
		probe: "passive",
		limitedReasons: [],
		fullSandbox: true,
		explicitRoots: true,
		denyRead: true,
		denyWrite: true,
		tempRoot: true,
		networkIsolation: true,
		jobObjectKillTree: true,
		clearEnv: true,
	};
	const binaries = names.map((name) => {
		const data = Buffer.alloc(160);
		data.write("MZ");
		data.writeUInt32LE(64, 60);
		data.write("PE", 64);
		data.writeUInt16LE(0x8664, 68);
		data.writeUInt16LE(0x20b, 88);
		data.write(name, 96);
		zip.addFile(name, data);
		return { name, bytes: data.length, sha256: digest(data) };
	});
	const manifest = {
		...lock,
		schemaVersion: 2,
		product: "pi-square",
		gate: "G0",
		signed: false,
		fullSandboxVerified: false,
		verification: {
			contracts: "passed",
			release: "passed",
			passive: "passed",
			fullSandbox: "not_run",
			reason: "guest required",
		},
		capabilities: caps,
		binaries,
	};
	lock.sandboxSha256 = Object.fromEntries(binaries.map((b) => [b.name, b.sha256]));
	for (const name of ["LICENSE", "NOTICE", "README.md"]) zip.addFile(name, Buffer.from(name));
	change(manifest, zip);
	zip.addFile("manifest.json", Buffer.from(JSON.stringify(manifest)));
	const bytes = zip.toBuffer();
	lock.archiveSha256 = digest(bytes);
	return { bytes, lock, caps };
}

test("locked Actions transport and local input verify the same bytes without forwarding credentials", async () => {
	const { bytes, lock } = fixture();
	const zip = new AdmZip();
	zip.addFile("pi-square-windows-sandbox-x86_64-pc-windows-msvc-qa.zip", bytes);
	const outer = zip.toBuffer();
	const workflow = ".github/workflows/sandbox-build.yml";
	const transportSha256 = digest(outer);
	lock.actions = { workflow, runId: 11, artifactId: 42, transportSha256 };
	const run = {
		id: 11,
		repository: { full_name: repository },
		head_repository: { full_name: repository },
		path: workflow,
		event: "workflow_dispatch",
		status: "completed",
		conclusion: "success",
		head_branch: "main",
		head_sha: lock.commit,
	};
	const item = {
		id: 42,
		workflow_run: { id: 11, head_sha: lock.commit },
		name: `sandbox-qa-${lock.commit}`,
		expired: false,
		expires_at: "2099-01-01T00:00:00Z",
		digest: `sha256:${transportSha256}`,
		size_in_bytes: outer.length,
	};
	const api = `https://api.github.com/repos/${repository}/actions`;
	const location = "https://example.blob.core.windows.net/qa";
	const fetchWith = (runChanges = {}, itemChanges = {}, redirect = location, blob = outer) =>
		fetchArtifact(lock, {
			token: "fixture",
			request: async (url, options) => {
				if (String(url) === location) {
					assert.equal(options.headers, undefined);
					assert.equal(options.redirect, "error");
					return new Response(blob);
				}
				assert.equal(options.headers.Authorization, "Bearer fixture");
				assert.equal(options.redirect, "manual");
				if (url === `${api}/runs/11`) return Response.json({ ...run, ...runChanges });
				if (url === `${api}/artifacts/42`) return Response.json({ ...item, ...itemChanges });
				assert.equal(url, `${api}/artifacts/42/zip`);
				return Response.redirect(redirect, 302);
			},
		});
	assert.deepEqual(await fetchWith(), bytes);
	for (const change of [
		{ conclusion: "failure" },
		{ path: "other" },
		{ head_sha: "b".repeat(40) },
		{ head_repository: { full_name: "other" } },
		{ event: "push" },
	])
		await assert.rejects(fetchWith(change), /workflow run/);
	for (const change of [
		{ id: 99 },
		{ expired: true },
		{ expires_at: "2020-01-01" },
		{ workflow_run: { id: 12 } },
		{ digest: `sha256:${lock.archiveSha256}` },
	])
		await assert.rejects(fetchWith({}, change), /artifact metadata/);
	await assert.rejects(fetchWith({}, {}, "https://other.example/"), /download origin/);
	await assert.rejects(fetchWith({}, {}, location, Buffer.alloc(outer.length)), /transport SHA-256/);
	await assert.rejects(fetchArtifact(lock, { request: async () => new Response(null, { status: 403 }) }), /403/);
	lock.archiveSha256 = transportSha256;
	await assert.rejects(fetchWith(), /archive SHA-256/);
	delete lock.actions;
	await assert.rejects(fetchWith(), /Actions lock/);
});

function local(t) {
	const root = mkdtempSync(join(tmpdir(), "sandbox-qa-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const { bytes, lock, caps } = fixture();
	const path = join(root, "qa.zip");
	writeFileSync(path, bytes);
	return {
		lock,
		destinationDir: join(root, "windows"),
		env: {
			PI_SQUARE_BUILD_ENV: "test",
			PI_SQUARE_VENDOR_PLATFORM: "win32-x64",
			PI_SQUARE_WINDOWS_SANDBOX_ARCHIVE: path,
			PI_SQUARE_WINDOWS_SANDBOX_ARCHIVE_SHA256: lock.archiveSha256,
		},
		inspect: () => caps,
	};
}

test("stages the exact approved ZIP and notices once after a passive probe", (t) => {
	const options = local(t);
	const result = prepareSandbox(options);
	assert.deepEqual(readdirSync(options.destinationDir).sort(), [...names, "LICENSE", "NOTICE"].sort());
	assert.throws(() => prepareSandbox(options), /EEXIST/);
	for (const { name, sha256 } of [...result.binaries, ...result.notices])
		assert.equal(digest(readFileSync(join(options.destinationDir, name))), sha256);
});

test("rejects overrides and unapproved bytes before probing", (t) => {
	const opts = local(t);
	opts.inspect = () => assert.fail("ran probe");
	for (const override of [
		{ PI_SQUARE_BUILD_ENV: "production" },
		{ PI_SQUARE_VENDOR_PLATFORM: "win32-arm64" },
		{ PI_SQUARE_WINDOWS_SANDBOX_HOST_PATH: "external" },
		{ PI_SQUARE_WINDOWS_SANDBOX_ARCHIVE_SHA256: "wrong" },
	])
		assert.throws(() => prepareSandbox({ ...opts, env: { ...opts.env, ...override } }), /rejected/);
	writeFileSync(opts.env.PI_SQUARE_WINDOWS_SANDBOX_ARCHIVE, "changed");
	assert.throws(() => prepareSandbox(opts), /archive SHA-256/);
	assert.equal(existsSync(opts.destinationDir), false);
});

test("failed probe or changed copy leaves no staged candidate", (t) => {
	const opts = local(t);
	assert.throws(() => prepareSandbox({ ...opts, inspect: () => ({ ...opts.inspect(), denyRead: 1 }) }), /passive/);
	assert.throws(
		() =>
			prepareSandbox({
				...opts,
				inspect: (source) => {
					writeFileSync(join(source, names[1]), "changed");
					return opts.inspect();
				},
			}),
		/staged digest/,
	);
	assert.equal(existsSync(opts.destinationDir), false);
});

for (const [reason, change] of Object.entries({
	commit: (m) => {
		m.commit = null;
	},
	sourceTree: (m) => {
		m.sourceTree = "a".repeat(40);
	},
	schema: (m) => {
		m.schemaVersion = 1;
	},
	product: (m) => {
		m.product = "other";
	},
	target: (m) => {
		m.target = "arm64";
	},
	signed: (m) => {
		m.signed = true;
	},
	verification: (m) => {
		m.verification.release = "not_run";
	},
	capability: (m) => {
		m.capabilities.networkIsolation = 1;
	},
	duplicate: (m) => {
		m.binaries[2] = m.binaries[1];
	},
	size: (m) => {
		m.binaries[1].bytes++;
	},
	hash: (m) => {
		m.binaries[2].sha256 = "0".repeat(64);
	},
	architecture: (_, zip) => {
		const data = zip.readFile(names[1]);
		data.writeUInt16LE(0xaa64, 68);
		zip.updateFile(names[1], data);
	},
	link: (_, zip) => {
		zip.getEntry("NOTICE").attr = (0o120777 << 16) >>> 0;
	},
	extra: (_, zip) => zip.addFile("extra.exe", Buffer.from("x")),
}))
	test(`rejects ${reason} even when the archive digest matches`, () => {
		const { bytes, lock } = fixture(change);
		assert.throws(() => verifyBundle(bytes, lock), /rejected/);
	});

test("rejects duplicate names, aliases, traversal, mismatched local header and inflated size", () => {
	const zip = new AdmZip();
	for (const name of ["ABC", "XYZ"]) zip.addFile(name, Buffer.from("one"));
	const data = zip.toBuffer();
	for (const name of ["ABC", "abc", "../", "/xy", "C:x"]) {
		const altered = Buffer.from(data.toString("latin1").replaceAll("XYZ", name), "latin1");
		assert.throws(() => readBundle(altered, ["ABC", "XYZ"]), /rejected/);
	}
	const localHeader = Buffer.from(data);
	localHeader[30]++;
	assert.throws(() => readBundle(localHeader, ["ABC", "XYZ"]), /local entry/);
	data.writeUInt32LE(0x10000000, data.indexOf(Buffer.from("PK\x01\x02")) + 24);
	assert.throws(() => readBundle(data, ["ABC", "XYZ"]), /expanded size/);
});
