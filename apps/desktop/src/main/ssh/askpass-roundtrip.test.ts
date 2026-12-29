import { execFile } from "node:child_process";
import { link, mkdir, mkdtemp, rm, unlink } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { SshHost } from "@pi-square/ssh-transport";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { findLauncher } from "./askpass-assets.js";
import { disposeAskpassChannel, resolveAskpassEnvironment } from "./askpass-runtime.js";
import type { SshPromptUserAnswer, SshPromptUserRequest } from "./ssh-prompt-service.js";

const run = promisify(execFile);
const desktop = join(import.meta.dirname, "../../..");
const fixture = vi.hoisted(() => ({
	root: "",
	ask: vi.fn<(request: SshPromptUserRequest, scope: { signal: AbortSignal }) => Promise<SshPromptUserAnswer>>(),
	put: vi.fn(),
}));
vi.mock("electron", () => ({
	app: { isPackaged: false, getAppPath: () => fixture.root, getPath: () => process.execPath },
}));
vi.mock("../credentials/desktop-credential-vault.js", () => ({
	getDesktopCredentialVault: () => ({ isAvailable: () => true, has: () => false, put: fixture.put }),
}));
vi.mock("../logger.js", () => ({ getAppLogger: () => ({ warn: vi.fn() }) }));
vi.mock("./ssh-prompt-broker.js", () => ({ askSshPromptInRenderer: fixture.ask }));

const hosts: SshHost[] = ["h1", "h2"].map((id) => ({ id, target: `${id}.invalid`, label: id, source: "manual" }));
const resolveHost = (id: string) => hosts.find((host) => host.id === id);

beforeAll(async () => {
	await mkdir(join(desktop, "dist"), { recursive: true });
	fixture.root = await mkdtemp(join(desktop, "dist", "ssh askpass-"));
	const output = join(fixture.root, "dist", "git-ssh", `${process.platform}-${process.arch}`);
	await run(process.execPath, [join(desktop, "scripts", "build-git-ssh.mjs"), output]);
}, 60000);
afterEach(() => {
	for (const { id } of hosts) disposeAskpassChannel(id);
	vi.clearAllMocks();
});
afterAll(async () => {
	if (fixture.root) await rm(fixture.root, { recursive: true, force: true, maxRetries: 4 });
});

function invoke(env: Record<string, string>, prompt: string, override: Record<string, string> = {}) {
	return run(env.SSH_ASKPASS, [prompt], {
		env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, ...env, ...override },
		timeout: 10000,
	});
}

describe("随包 SSH askpass 与本地认证通道", () => {
	it("口令走 stdout，提示保留主机标识和发起认证的进程号", async () => {
		const env = resolveAskpassEnvironment("h1", resolveHost);
		fixture.ask.mockResolvedValue({ ok: true, value: "synthetic" });
		const prompt = "me@h1.invalid's password: ";
		expect((await invoke(env, prompt)).stdout.trim()).toBe("synthetic");
		expect(fixture.ask.mock.calls[0][0]).toMatchObject({ hostId: "h1", prompt, kind: "password" });
		const phrase = "Enter passphrase for key '/fixture/key': ";
		expect((await invoke(env, phrase)).stdout.trim()).toBe("synthetic");
		expect(fixture.ask.mock.calls[1][0]).toMatchObject({ hostId: "h1", prompt: phrase, kind: "passphrase" });
	});

	it("确认类提示只以退出码表达同意；拒绝不会给 ssh 答案", async () => {
		const env = resolveAskpassEnvironment("h1", resolveHost);
		fixture.ask.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: false });
		expect((await invoke(env, "fingerprint", { SSH_ASKPASS_PROMPT: "confirm" })).stdout).toBe("");
		expect(fixture.ask.mock.calls[0][0]).toMatchObject({ kind: "confirm", rememberable: false });
		await expect(invoke(env, "Are you sure (yes/no)?")).rejects.toMatchObject({ code: 1 });
	});

	it("令牌仅属于本次连接，断线后重签，不接受另一主机或空渠道", async () => {
		const first = resolveAskpassEnvironment("h1", resolveHost);
		const other = resolveAskpassEnvironment("h2", resolveHost);
		await expect(
			invoke(first, "password:", { PI_SQUARE_GIT_SSH_TOKEN: other.PI_SQUARE_GIT_SSH_TOKEN }),
		).rejects.toMatchObject({ code: 1 });
		await expect(invoke(first, "password:", { PI_SQUARE_GIT_SSH_ENDPOINT: "" })).rejects.toMatchObject({ code: 1 });
		const next = resolveAskpassEnvironment("h1", resolveHost);
		await expect(invoke(first, "password:")).rejects.toMatchObject({ code: 1 });
		expect(fixture.ask).not.toHaveBeenCalled();
		fixture.ask.mockResolvedValueOnce({ ok: true, value: "fresh" });
		expect((await invoke(next, "password:")).stdout.trim()).toBe("fresh");
	});

	it("管理器撤销租约后不再接收回填，也不影响后来挂接的同名连接", async () => {
		const old = new AbortController();
		const first = resolveAskpassEnvironment("h1", resolveHost, old.signal);
		const current = new AbortController();
		const second = resolveAskpassEnvironment("h1", resolveHost, current.signal);
		old.abort();
		await expect(invoke(first, "password:")).rejects.toMatchObject({ code: 1 });
		fixture.ask.mockResolvedValueOnce({ ok: true, value: "current" });
		expect((await invoke(second, "password:")).stdout.trim()).toBe("current");
		current.abort();
		await expect(invoke(second, "password:")).rejects.toMatchObject({ code: 1 });
		expect(fixture.ask).toHaveBeenCalledOnce();
	});

	it("换代撤销在途授权，迟到的口令既不存储也不回传", async () => {
		const first = resolveAskpassEnvironment("h1", resolveHost);
		let show!: (signal: AbortSignal) => void;
		let decide!: (value: SshPromptUserAnswer) => void;
		const shown = new Promise<AbortSignal>((resolve) => {
			show = resolve;
		});
		const decision = new Promise<SshPromptUserAnswer>((resolve) => {
			decide = resolve;
		});
		fixture.ask.mockImplementationOnce((_request, scope) => {
			show(scope.signal);
			return decision;
		});
		const pending = invoke(first, "me@h1.invalid's password: ");
		const signal = await shown;
		resolveAskpassEnvironment("h1", resolveHost);
		expect(signal.aborted).toBe(true);
		decide({ ok: true, value: "late", remember: true });
		await expect(pending).rejects.toMatchObject({ code: 1, stdout: "" });
		expect(fixture.put).not.toHaveBeenCalled();
	});

	it("拒绝硬链接启动脚本，资源不可用时不继承父进程 askpass", async () => {
		const entry = findLauncher()?.entry;
		if (!entry) throw new Error("Missing synthetic launcher");
		const alias = join(fixture.root, "alias.cjs");
		await link(entry, alias);
		try {
			expect(resolveAskpassEnvironment("h1", resolveHost)).toEqual({ SSH_ASKPASS_REQUIRE: "never" });
		} finally {
			await unlink(alias);
		}
	});
});
