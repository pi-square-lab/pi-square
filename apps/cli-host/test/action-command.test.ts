import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACTION_RPC_ENDPOINT_FILE_ENV, writeActionRpcEndpoint } from "@pi-square/action-rpc";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseActionCommand, runActionCommand } from "../src/action-command.js";
import { useCliHome } from "./support/cli-home.js";

async function closedLoopbackPort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	await new Promise<void>((resolve) => server.close(() => resolve()));
	if (!address || typeof address === "string") throw new Error("expected a TCP address");
	return address.port;
}

async function exitCodeOf(args: string[]): Promise<number> {
	const command = parseActionCommand(["action", ...args]);
	if (!command) throw new Error("expected an action command");
	return runActionCommand(command);
}

describe("pi-square action exit codes", () => {
	let directory: string;

	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), "pi-square-action-cli-"));
		const { home } = useCliHome(directory);
		vi.stubEnv(ACTION_RPC_ENDPOINT_FILE_ENV, join(home, "action-server.json"));
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		await rm(directory, { recursive: true, force: true });
	});

	it("exits 2 for invalid arguments", async () => {
		await expect(exitCodeOf(["search", "--help"])).resolves.toBe(2);
		await expect(exitCodeOf(["describe"])).resolves.toBe(2);
	});

	it("exits 3 when no running action server is advertised", async () => {
		await expect(exitCodeOf(["search", "x"])).resolves.toBe(3);
	});

	it("exits 3 when the advertised action server is unreachable", async () => {
		const port = await closedLoopbackPort();
		writeActionRpcEndpoint({ transport: "http", url: `http://127.0.0.1:${port}`, token: "token" });
		await expect(exitCodeOf(["search", "x"])).resolves.toBe(3);
	});
});
