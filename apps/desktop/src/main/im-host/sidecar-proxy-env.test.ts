import { EventEmitter } from "node:events";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { getPiSquareHomePath } from "@pi-square/action-rpc";
import { afterEach, describe, expect, it, vi } from "vitest";

const spawnCalls: Array<{ command: string; args: string[]; options: Record<string, unknown> }> = [];

vi.mock("node:child_process", () => ({
	spawn: (command: string, args: string[], options: Record<string, unknown>) => {
		spawnCalls.push({ command, args, options });
		const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
		const stdin = new PassThrough();
		child.pid = 4321;
		child.stdout = new PassThrough();
		child.stderr = new PassThrough();
		child.stdin = stdin;
		// The manager waits for a real exit during stop(); emit one so the
		// fake child does not hold the test open.
		child.kill = () => {
			setImmediate(() => child.emit("exit", 0, null));
			return true;
		};
		stdin.on("finish", () => setImmediate(() => child.emit("exit", 0, null)));
		child.exitCode = null;
		return child;
	},
}));

const { SidecarManager } = await import("./sidecar-manager.js");

function baseConfig() {
	return {
		binaryPath: "/tmp/im-gateway",
		codingAgent: {
			bin: process.execPath,
			packageDir: join(import.meta.dirname, "coding-agent"),
			runAsNode: true as const,
			prefixArgs: ["agent-rpc-cli.mjs", "--scenario", "im-claw"],
		},
		conversationCwd: "/tmp/conversation",
		state: [],
		discord: { botToken: "tok" },
	};
}

afterEach(() => {
	vi.unstubAllEnvs();
	spawnCalls.length = 0;
});

/**
 * The Go sidecar reads proxy settings from its environment only. Losing the
 * resolved proxy on the way to spawn() is invisible until the bridge fails
 * to reach the platform, so pin the wiring here.
 */
describe("sidecar 进程的代理环境", () => {
	it("把解析出的代理变量传给子进程", async () => {
		const manager = new SidecarManager({ readyTimeoutMs: 5_000, shutdownGraceMs: 50, backoffMs: [10] });
		await manager.start(() => ({
			...baseConfig(),
			proxyEnv: { HTTPS_PROXY: "http://127.0.0.1:7890", NO_PROXY: "127.0.0.1,localhost" },
		}));

		const env = spawnCalls.at(-1)?.options.env as NodeJS.ProcessEnv;
		expect(env.HTTPS_PROXY).toBe("http://127.0.0.1:7890");
		expect(env.NO_PROXY).toBe("127.0.0.1,localhost");
		await manager.stop();
	});

	it("pins the host and excludes inherited credentials and executable overrides", async () => {
		vi.stubEnv("PI_SQUARE_IM_DESKTOP_BIN", "foreign");
		vi.stubEnv("TENGEN_HOME", "foreign");
		vi.stubEnv("NODE_OPTIONS", "foreign");
		vi.stubEnv("OPENAI_API_KEY", "synthetic");
		const manager = new SidecarManager({ readyTimeoutMs: 5_000, shutdownGraceMs: 50, backoffMs: [10] });
		await manager.start(() => ({
			...baseConfig(),
			proxyEnv: { PI_SQUARE_IM_DESKTOP_PACKAGE_DIR: "foreign", PI_SQUARE_HOME: "foreign", NODE_PATH: "foreign" },
		}));
		const env = spawnCalls.at(-1)?.options.env as NodeJS.ProcessEnv;
		expect(env.PI_SQUARE_IM_DESKTOP_BIN).toBe(process.execPath);
		expect(env.PI_SQUARE_IM_DESKTOP_PACKAGE_DIR).toBe(baseConfig().codingAgent.packageDir);
		expect(env.PI_SQUARE_HOME).toBe(getPiSquareHomePath());
		for (const key of ["TENGEN_HOME", "NODE_PATH", "NODE_OPTIONS", "OPENAI_API_KEY"])
			expect(env[key]).toBeUndefined();
		await manager.stop();
	});

	it("没有代理时不注入额外变量", async () => {
		const manager = new SidecarManager({ readyTimeoutMs: 5_000, shutdownGraceMs: 50, backoffMs: [10] });
		await manager.start(baseConfig);

		const env = spawnCalls.at(-1)?.options.env as NodeJS.ProcessEnv;
		expect(env.HTTPS_PROXY).toBeUndefined();
		await manager.stop();
	});
});
