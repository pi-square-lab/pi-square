import nodePath from "node:path";
import { describe, expect, it, vi } from "vitest";
import { NodeCommandProcessAbortedError } from "../../src/coding/host/command-process.js";
import { createNodePiSquareDesktopCommandPort } from "../../src/coding/host/pi-square-desktop-command-port.js";
import { type CommandProcessPort, DesktopCommandAbortedError } from "../../src/coding/shared/desktop-command.js";

describe("Node pi-square Desktop command port", () => {
	it("prefers the explicit environment executable without reading configuration", async () => {
		const readTextFile = vi.fn<() => Promise<string>>();
		const port = createNodePiSquareDesktopCommandPort({
			environment: { PI_SQUARE_DESKTOP_EXE: "C:\\tools\\pi-square.exe" },
			fileExists: async (filePath) => filePath === "C:\\tools\\pi-square.exe",
			readTextFile,
		});

		await expect(port.locate()).resolves.toEqual({ path: "C:\\tools\\pi-square.exe" });
		expect(readTextFile).not.toHaveBeenCalled();
	});

	it("uses a valid configured executable before platform defaults", async () => {
		const requestedFiles: string[] = [];
		const port = createNodePiSquareDesktopCommandPort({
			platform: "linux",
			environment: {},
			piSquareHomePath: "/home/test/.pi-square",
			fileExists: async (filePath) => filePath === "/opt/pi-square/pi-square",
			readTextFile: async (filePath) => {
				requestedFiles.push(filePath);
				return JSON.stringify({ piSquareAppPath: "/opt/pi-square/pi-square", ignored: true });
			},
		});

		await expect(port.locate()).resolves.toEqual({ path: "/opt/pi-square/pi-square" });
		expect(requestedFiles).toEqual([nodePath.join("/home/test/.pi-square", "desktop-config.json")]);
	});

	it("reports a stale configured path when a default executable is available", async () => {
		const port = createNodePiSquareDesktopCommandPort({
			platform: "darwin",
			environment: {},
			piSquareHomePath: "/home/test/.pi-square",
			fileExists: async (filePath) => filePath === "/Applications/pi-square.app/Contents/MacOS/pi-square",
			readTextFile: async () => JSON.stringify({ piSquareAppPath: "/old/pi-square" }),
		});

		await expect(port.locate()).resolves.toEqual({
			path: "/Applications/pi-square.app/Contents/MacOS/pi-square",
			staleConfiguredPath: "/old/pi-square",
		});
	});

	it("includes a stale configured path when no executable can be found", async () => {
		const port = createNodePiSquareDesktopCommandPort({
			platform: "linux",
			environment: {},
			piSquareHomePath: "/home/test/.pi-square",
			fileExists: async () => false,
			readTextFile: async () => JSON.stringify({ piSquareAppPath: "/old/pi-square" }),
		});

		await expect(port.locate()).rejects.toThrow("Configured piSquareAppPath is stale: /old/pi-square");
	});

	it("maps Node process cancellation to the platform-neutral command error", async () => {
		const commandProcess: CommandProcessPort = {
			async run() {
				throw new NodeCommandProcessAbortedError();
			},
		};
		const port = createNodePiSquareDesktopCommandPort({ commandProcess });

		await expect(port.run("pi-square", [], { timeoutMs: 1 })).rejects.toBeInstanceOf(DesktopCommandAbortedError);
	});
});
