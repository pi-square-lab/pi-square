import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { app } from "electron";
import { afterEach, describe, expect, test, vi } from "vitest";

// 形参必须显式声明：断言要读第二个参数（runAgentRuntimeCli 的 options）。
const runtimeSelector = vi.hoisted(() =>
	vi.fn(async (_args: readonly string[], _options?: { injectRuntimeCredentials?: unknown }) => {}),
);

vi.mock("electron", () => ({
	app: {
		isPackaged: true,
		getAppPath: () => "C:\\app",
	},
}));

vi.mock("@pi-square/cli-host", () => ({
	runAgentRuntimeCli: runtimeSelector,
}));

import { runAgentRpcCommand } from "../cli/agent-rpc-command.js";
import { buildCodingAgentSpec } from "./coding-agent-spec.js";

const originalResourcesPath = Object.getOwnPropertyDescriptor(process, "resourcesPath");
const originalPackageDir = process.env.PI_SQUARE_PACKAGE_DIR;

function normalizePathSeparators(value: string): string {
	return value.replaceAll("\\", "/");
}

afterEach(() => {
	vi.restoreAllMocks();
	runtimeSelector.mockClear();
	if (originalResourcesPath) {
		Object.defineProperty(process, "resourcesPath", originalResourcesPath);
	} else {
		Reflect.deleteProperty(process, "resourcesPath");
	}
	if (originalPackageDir === undefined) {
		delete process.env.PI_SQUARE_PACKAGE_DIR;
	} else {
		process.env.PI_SQUARE_PACKAGE_DIR = originalPackageDir;
	}
});

describe("IM coding-agent invocation", () => {
	test("builds the Windows executable prefix without a Runtime selector", () => {
		vi.spyOn(process, "platform", "get").mockReturnValue("win32");
		Object.defineProperty(process, "resourcesPath", {
			configurable: true,
			value: "C:\\resources",
		});

		const spec = buildCodingAgentSpec();
		if (!spec.prefixArgs || !spec.packageDir) {
			throw new Error("Windows coding-agent spec must include prefixArgs and packageDir");
		}

		expect({
			...spec,
			prefixArgs: spec.prefixArgs.map(normalizePathSeparators),
			packageDir: normalizePathSeparators(spec.packageDir),
		}).toMatchObject({
			bin: process.execPath,
			prefixArgs: ["C:/resources/coding-agent/dist/agent-rpc-cli.mjs", "--scenario", "im-claw"],
			runAsNode: true,
			packageDir: "C:/resources/coding-agent",
		});
		expect(spec.prefixArgs).not.toContain("--agent-runtime");
	});

	test("development uses the staged RPC bundle independently of the working directory", () => {
		const base = resolve("isolated-desktop");
		vi.stubGlobal("process", Object.create(process, { platform: { value: "linux" } }));
		const original = app.isPackaged;
		try {
			Object.assign(app, { isPackaged: false });
			vi.spyOn(app, "getAppPath").mockReturnValue(join(base, "dist", "main"));
			const packageDir = join(base, ".artifacts", "coding-agent");
			expect(
				buildCodingAgentSpec({ agentModel: { provider: "local", model: "fixture", reasoningLevel: "off" } }),
			).toEqual({
				bin: process.execPath,
				packageDir,
				runAsNode: true,
				prefixArgs: [
					join(packageDir, "dist", "agent-rpc-cli.mjs"),
					"--provider",
					"local",
					"--model",
					"fixture",
					"--thinking",
					"off",
					"--scenario",
					"im-claw",
				],
			});
		} finally {
			Object.assign(app, { isPackaged: original });
			vi.unstubAllGlobals();
		}
	});

	test("routes the Electron discriminator through the single CLI Runtime host", async () => {
		Object.defineProperty(process, "resourcesPath", {
			configurable: true,
			value: "C:\\resources",
		});

		await expect(runAgentRpcCommand(["--mode", "rpc"])).resolves.toBe(0);
		expect(runtimeSelector).toHaveBeenCalledWith(
			["--mode", "rpc"],
			expect.objectContaining({ durableEntries: join(process.resourcesPath, "coding-agent", "dist") }),
		);
	});

	test("即使凭据装配不可用也照常把子进程拉起来", async () => {
		// 保险库/日志子系统出问题时只能不注入凭据（自定义 provider 会自己报鉴权错），
		// 但绝不能让整个 Claw 子进程起不来——本地无鉴权 provider 本来还能用。
		Object.defineProperty(process, "resourcesPath", {
			configurable: true,
			value: "C:\\resources",
		});
		vi.doMock("../models/model-credential-store.js", () => {
			throw new Error("safeStorage unavailable");
		});
		const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);

		await expect(runAgentRpcCommand(["--mode", "rpc"])).resolves.toBe(0);

		expect(runtimeSelector).toHaveBeenCalledOnce();
		expect(runtimeSelector.mock.calls[0]?.[1]).toMatchObject({ injectRuntimeCredentials: undefined });
		expect(stderr).toHaveBeenCalledWith(expect.stringContaining("凭据注入不可用"));
		vi.doUnmock("../models/model-credential-store.js");
	});

	test("packages the Windows RPC entry from cli-app instead of the Legacy coding-agent CLI", () => {
		const preparePackPath = fileURLToPath(new URL("../../../scripts/prepare-pack.js", import.meta.url));
		const source = readFileSync(preparePackPath, "utf8");

		expect(source).toContain('join(cliAppDir, "scripts", "compile-standalone.mjs")');
		expect(source).toContain('join(stagedCodingAgentDir, "dist", "agent-rpc-cli.mjs")');
		expect(source).toContain('[cliCompiler, "--entry", "rpc", "--outfile", bundledAgentRpcCli]');
		expect(source).not.toContain('join(codingAgentDir, "dist", "cli.js")');
	});
});
