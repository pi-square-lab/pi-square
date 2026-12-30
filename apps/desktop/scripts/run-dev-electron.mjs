import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { Socket } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { resolveSystemPluginSelection } from "./stage-system-plugins.mjs";
import { canaryElectronLaunch } from "./ui-verification-canary.ts";
import { createWorkspaceId } from "./ui-verification-profile.ts";

const projectRoot = join(import.meta.dirname, "..");

function resolveRendererPort() {
	const rawPort = process.env.PI_SQUARE_DESKTOP_DEV_PORT ?? "3020";
	const port = Number(rawPort);
	if (!Number.isInteger(port) || port < 1 || port > 65_535) {
		throw new Error(`Invalid PI_SQUARE_DESKTOP_DEV_PORT: ${rawPort}`);
	}
	return port;
}

function waitForExit(child) {
	return new Promise((resolve, reject) => {
		child.once("error", reject);
		child.once("exit", (code, signal) => resolve({ code, signal }));
	});
}

export async function waitForRendererPort(
	port,
	{ timeoutMs = 120_000, retryIntervalMs = 100 } = {},
) {
	const startedAt = Date.now();
	while (Date.now() - startedAt < timeoutMs) {
		if (await canConnect(port)) return;
		await new Promise((resolve) => setTimeout(resolve, retryIntervalMs));
	}
	throw new Error(`Timed out after ${timeoutMs}ms waiting for renderer port 127.0.0.1:${port}`);
}

function canConnect(port) {
	return new Promise((resolve) => {
		const socket = new Socket();
		const finish = (connected) => {
			socket.removeAllListeners();
			socket.destroy();
			resolve(connected);
		};
		socket.setTimeout(1_000);
		socket.once("connect", () => finish(true));
		socket.once("error", () => finish(false));
		socket.once("timeout", () => finish(false));
		socket.connect(port, "127.0.0.1");
	});
}

export function resolveDevLaunchEnvironment(environment = process.env, homeDirectory = homedir()) {
	const verificationEnabled = environment.PI_SQUARE_UI_VERIFICATION === "1";
	const configDir =
		environment.PI_SQUARE_CONFIG_DIR?.trim() || (verificationEnabled ? ".pi-square-ui-verify" : ".pi-square-dev");
	const configuredUserDataDir = environment.PI_SQUARE_DESKTOP_USER_DATA_DIR?.trim();
	const userDataDir = configuredUserDataDir
		? resolve(configuredUserDataDir)
		: join(homeDirectory, configDir, "electron-user-data");
	return { configDir, userDataDir };
}

export function resolveDevPluginIds(
	environment = process.env,
	tenantResolver = resolveSystemPluginSelection,
) {
	if (Object.hasOwn(environment, "PI_SQUARE_PLUGIN_DEV")) {
		return environment.PI_SQUARE_PLUGIN_DEV ?? "";
	}
	const tenant = tenantResolver(environment.PI_SQUARE_TENANT, "development");
	return tenant.pluginIds ? Array.from(tenant.pluginIds).sort().join(",") : "";
}

export function resolveDevProcessEnvironment(environment = process.env) {
	const canary = environment.PI_SQUARE_UI_VERIFICATION === "1" && environment.PI_SQUARE_DESKTOP_RUNTIME_CANARY === "1";
	const result = {};
	for (const key of Object.keys(environment)) {
		if (/^TENGEN2?_|^PI_SQUARE_DESKTOP_CANARY_GENERATION$/i.test(key)) continue;
		if (canary && /^PI_SQUARE_DEV_AUTO_APPROVE_ACTIONS$/i.test(key)) continue;
		if (!canary && /^PI_SQUARE_DESKTOP_RUNTIME_CANARY$/i.test(key)) continue;
		result[key] = environment[key];
	}
	result.PI_SQUARE_DEV_AUTO_APPROVE_ACTIONS ??= "0";
	return result;
}

async function main() {
	const rendererPort = resolveRendererPort();
	const rendererUrl = `http://127.0.0.1:${rendererPort}`;
	await waitForRendererPort(rendererPort);

	const { default: electronPath } = await import("electron");
	const { configDir } = resolveDevLaunchEnvironment();
	const pluginIds = resolveDevPluginIds();
	const workspaceId = createWorkspaceId(realpathSync(join(projectRoot, "..", "..")));
	const canary = canaryElectronLaunch(process.env, join(tmpdir(), "pi-square-ui-verification", workspaceId), workspaceId);
	// 主入口之前仅传 Chromium 开关；专项参数由宿主代次产生，不转发 argv 或环境中的任意参数。
	const electronArgs = canary ? ["--disable-gpu"] : [];
	electronArgs.push(join(projectRoot, "dist", "main", "index.js"));
	if (canary) electronArgs.push(canary.argument);

	const electronProcess = spawn(electronPath, electronArgs, {
		cwd: projectRoot,
		env: {
			...resolveDevProcessEnvironment(),
			PI_SQUARE_CONFIG_DIR: configDir,
			PI_SQUARE_DESKTOP_DEV_URL: rendererUrl,
			PI_SQUARE_PLUGIN_DEV: pluginIds,
		},
		stdio: "inherit",
	});
	for (const signal of ["SIGINT", "SIGTERM"]) {
		process.once(signal, () => electronProcess.kill(signal));
	}
	const exit = waitForExit(electronProcess);
	if (canary && electronProcess.pid) {
		try {
			canary.started(electronProcess.pid);
		} catch (error) {
			electronProcess.kill();
			await exit;
			throw error;
		}
	}
	const electronResult = await exit;
	canary?.exited(electronProcess.pid, electronResult.code);
	if (electronResult.signal) {
		process.exitCode = 1;
		return;
	}
	process.exitCode = electronResult.code ?? 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
