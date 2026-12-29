import { spawnSync } from "node:child_process";
import { link, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createLauncherSource, ensureMacosAdHocSignature, ensurePiSquareCommandShim } from "./dev-cli-shim";

const location = vi.hoisted(() => ({ root: "" }));
vi.mock("@pi-square/coding-agent/config", () => ({ getAgentDir: () => location.root }));

it.runIf(process.platform === "win32")(
	"copies a launcher and refuses to overwrite a linked target record",
	async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-square-shim-"));
		location.root = root;
		try {
			const original = join(root, "pi-square.exe");
			await writeFile(original, "launcher");
			const shim = await ensurePiSquareCommandShim(original);
			expect(await readFile(shim, "utf8")).toBe("launcher");
			expect(await readFile(`${shim}.target`, "utf8")).toBe(original);
			const foreign = join(root, "foreign");
			await writeFile(foreign, "unrelated");
			await rm(`${shim}.target`);
			await link(foreign, `${shim}.target`);
			await expect(ensurePiSquareCommandShim(original)).rejects.toThrow(/file link/);
			expect(await readFile(foreign, "utf8")).toBe("unrelated");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	},
);

it("forwards the RPC handshake, last frame, stderr and exit status across the dev launcher", async () => {
	const appRoot = await mkdtemp(join(tmpdir(), "pi-square dev shim-"));
	try {
		const mainEntryPath = join(appRoot, "fake-electron.mjs");
		const entry = join(appRoot, "launcher.mjs");
		await writeFile(
			mainEntryPath,
			`
			let input = "";
			for await (const chunk of process.stdin) input += chunk;
			console.error("diagnostic");
			console.log(JSON.stringify({ input, arg: process.argv[2] }));
			process.exitCode = 3;
		`,
		);
		await writeFile(entry, createLauncherSource({ appRoot, mainEntryPath, electronPath: process.execPath }));
		const result = spawnSync(process.execPath, [entry, "arg with spaces"], {
			encoding: "utf8",
			input: "hello\n",
			timeout: 5000,
		});
		expect(result.status, result.stderr).toBe(3);
		expect(result.stderr.trim()).toBe("diagnostic");
		expect(JSON.parse(result.stdout)).toEqual({ input: "hello\n", arg: "arg with spaces" });
	} finally {
		await rm(appRoot, { recursive: true, force: true });
	}
});

function recordingExec(failures: ReadonlySet<string> = new Set()) {
	const calls: string[][] = [];
	return {
		calls,
		exec: async (file: string, args: readonly string[]) => {
			calls.push([file, ...args]);
			if (failures.has(args[0] ?? "")) throw new Error(`${args[0]} failed`);
			return undefined;
		},
	};
}

describe("ensureMacosAdHocSignature", () => {
	it("leaves a binary alone when its signature is already valid", async () => {
		const { calls, exec } = recordingExec();

		await expect(ensureMacosAdHocSignature("/dev/pi-square-cli-app", { platform: "darwin", exec })).resolves.toBe(
			false,
		);

		expect(calls).toEqual([["codesign", "--verify", "/dev/pi-square-cli-app"]]);
	});

	it("never signs on failed verification", async () => {
		const { calls, exec } = recordingExec(new Set(["--verify"]));

		await expect(ensureMacosAdHocSignature("/dev/pi-square-cli-app", { platform: "darwin", exec })).rejects.toThrow(
			/not authorized/,
		);

		expect(calls).toEqual([["codesign", "--verify", "/dev/pi-square-cli-app"]]);
	});

	it("does nothing on platforms without macOS code signing", async () => {
		const { calls, exec } = recordingExec();

		await expect(
			ensureMacosAdHocSignature("C:/dev/pi-square-cli-app.exe", { platform: "win32", exec }),
		).resolves.toBe(false);
		await expect(ensureMacosAdHocSignature("/dev/pi-square-cli-app", { platform: "linux", exec })).resolves.toBe(
			false,
		);

		expect(calls).toEqual([]);
	});

	it("reports which binary could not be re-signed instead of leaving a silently broken CLI", async () => {
		const { exec } = recordingExec(new Set(["--verify", "--force"]));

		await expect(ensureMacosAdHocSignature("/dev/pi-square-cli-app", { platform: "darwin", exec })).rejects.toThrow(
			"/dev/pi-square-cli-app",
		);
	});
});
