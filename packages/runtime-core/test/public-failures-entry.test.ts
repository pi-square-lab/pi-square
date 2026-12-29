import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readRuntimeFailure, sessionBusyError } from "../src/failures.js";
import { KernelError } from "../src/kernel/errors.js";

describe("public failures entry", () => {
	it("会话忙仍使用原内核错误及错误码", () => {
		const error = sessionBusyError();
		expect(error).toBeInstanceOf(KernelError);
		expect(error.code).toBe("session_busy");
	});
	it("exposes the structured reader without loading provider implementations", () => {
		const packageManifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
			exports?: Record<string, { import?: string; types?: string }>;
		};
		const portableSources = ["../src/failures.ts", "../src/failure-contract.ts"].map((path) =>
			readFileSync(new URL(path, import.meta.url), "utf8"),
		);

		expect(packageManifest.exports?.["./failures"]).toEqual({
			types: "./dist/failures.d.ts",
			import: "./dist/failures.js",
		});
		expect(portableSources.join("\n")).not.toContain("@pi-square/ai");
		expect(
			readRuntimeFailure({
				code: "MCP_RELOAD_FAILED",
				message: "reload failed",
				retryable: false,
				origin: "extension",
			}),
		).toMatchObject({ code: "MCP_RELOAD_FAILED", origin: "extension" });
	});
});
