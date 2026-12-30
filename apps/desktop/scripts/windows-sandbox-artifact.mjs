import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { archiveLimit, digest, readBundle, repository, validateLock, verifyBundle } from "./windows-sandbox-qa.mjs";

const archive = "pi-square-windows-sandbox-x86_64-pc-windows-msvc-qa.zip";
const api = `https://api.github.com/repos/${repository}/actions`;
const workflow = ".github/workflows/sandbox-build.yml";
function check(ok, field) {
	if (!ok) throw new Error(`[sandbox-artifact] rejected ${field}`);
}

async function bounded(response, limit) {
	check(response.status === 200 && response.body, `HTTP ${response.status}`);
	const chunks = [];
	let total = 0;
	for await (const chunk of response.body) {
		total += chunk.length;
		check(total <= limit, "response size");
		chunks.push(chunk);
	}
	return Buffer.concat(chunks);
}

export async function fetchArtifact(lock, { token, request = fetch } = {}) {
	validateLock(lock);
	const a = lock.actions;
	check(
		a?.workflow === workflow &&
			[a.runId, a.artifactId].every((id) => Number.isSafeInteger(id) && id > 0) &&
			/^[a-f0-9]{64}$/.test(a.transportSha256),
		"Actions lock",
	);
	const headers = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
	if (token) headers.Authorization = `Bearer ${token}`;
	const get = (path) => request(`${api}/${path}`, { headers, redirect: "manual", signal: AbortSignal.timeout(30000) });
	const json = async (path) => JSON.parse((await bounded(await get(path), 1024 * 1024)).toString("utf8"));
	const run = await json(`runs/${a.runId}`);
	check(
		run.id === a.runId &&
			run.repository?.full_name === repository &&
			run.head_repository?.full_name === repository &&
			run.path === workflow &&
			run.event === "workflow_dispatch" &&
			run.status === "completed" &&
			run.conclusion === "success" &&
			run.head_branch === "main" &&
			run.head_sha === lock.commit,
		"workflow run",
	);
	const path = `artifacts/${a.artifactId}`;
	const item = await json(path);
	check(
		item.id === a.artifactId &&
			item.workflow_run?.id === a.runId &&
			item.workflow_run.head_sha === lock.commit &&
			item.name === `sandbox-qa-${lock.commit}` &&
			item.expired === false &&
			Date.parse(item.expires_at) > Date.now() &&
			item.digest === `sha256:${a.transportSha256}` &&
			Number.isSafeInteger(item.size_in_bytes) &&
			item.size_in_bytes > 0 &&
			item.size_in_bytes <= archiveLimit,
		"artifact metadata",
	);
	const redirect = await get(`${path}/zip`);
	check(redirect.status === 302, "download redirect");
	const url = new URL(redirect.headers.get("location"));
	check(
		url.protocol === "https:" &&
			!url.port &&
			!url.username &&
			!url.password &&
			url.hostname.endsWith(".blob.core.windows.net"),
		"download origin",
	);
	// 签名传输地址只用一次，绝不沿用 GitHub API 请求头或跟随二次重定向。
	const outer = await bounded(
		await request(url, { redirect: "error", signal: AbortSignal.timeout(90000) }),
		item.size_in_bytes,
	);
	check(outer.length === item.size_in_bytes && digest(outer) === a.transportSha256, "transport SHA-256");
	const bytes = readBundle(outer, [archive]).get(archive);
	verifyBundle(bytes, lock);
	return bytes;
}

async function main() {
	check(
		process.env.PI_SQUARE_BUILD_ENV === "test" &&
			process.env.PI_SQUARE_VENDOR_PLATFORM === "win32-x64" &&
			process.env.GITHUB_ENV &&
			!process.env.PI_SQUARE_WINDOWS_SANDBOX_ARCHIVE &&
			!process.env.PI_SQUARE_WINDOWS_SANDBOX_ARCHIVE_SHA256,
		"CI mode",
	);
	const lock = JSON.parse(readFileSync(join(import.meta.dirname, "windows-sandbox-qa.lock.json"), "utf8"));
	const bytes = await fetchArtifact(lock, { token: process.env.PI_SQUARE_SANDBOX_ACTIONS_TOKEN });
	const dir = mkdtempSync(join(tmpdir(), "pi-square-input-"));
	try {
		const path = join(dir, archive);
		check(!/[\r\n]/.test(path), "temporary path");
		writeFileSync(path, bytes, { flag: "wx" });
		writeFileSync(
			process.env.GITHUB_ENV,
			`PI_SQUARE_WINDOWS_SANDBOX_ARCHIVE=${path}\nPI_SQUARE_WINDOWS_SANDBOX_ARCHIVE_SHA256=${lock.archiveSha256}\n`,
			{ flag: "a" },
		);
		console.log(
			`[sandbox-artifact] run=${lock.actions.runId} artifact=${lock.actions.artifactId} transport=${lock.actions.transportSha256} archive=${lock.archiveSha256}`,
		);
	} catch (error) {
		rmSync(dir, { recursive: true, force: true });
		throw error;
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		await main();
	} catch (error) {
		console.error(
			error.message?.startsWith("[sandbox-") ? error.message : "[sandbox-artifact] download or validation failed",
		);
		process.exitCode = 1;
	}
}
