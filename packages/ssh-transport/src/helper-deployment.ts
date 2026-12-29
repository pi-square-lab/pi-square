import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { isAbsolute, join, parse, resolve, sep } from "node:path";
import {
	HELPER_PROTOCOL_VERSION,
	isCompatibleHelperVersion,
	SshHelperClient,
	type SshHelperHello,
} from "./helper-client.js";
import { buildHelperCommand } from "./remote-command.js";
import type { RemotePlatform, SshConnection } from "./ssh-connection.js";

export interface SshHelperTarget {
	readonly os: "linux" | "darwin";
	readonly arch: "amd64" | "arm64";
}

/** 由受信宿主固定随包构建的绝对路径；不允许项目、环境变量或远端指定本机来源。 */
export type SshHelperBinaryResolver = (target: SshHelperTarget) => string | undefined;

export interface ConnectSshHelperOptions {
	readonly resolveBinary: SshHelperBinaryResolver;
	/** 每一步降级的原因。helper 是可选加速，失败不该打断用户，但得留下可查的痕迹。 */
	readonly onDiagnostic?: (message: string) => void;
	readonly handshakeTimeoutMs?: number;
}

const HANDSHAKE_TIMEOUT_MS = 15_000;
export const runHelperDeployment = Symbol("runHelperDeployment");

function safeSegment(name: string): boolean {
	return (
		!!name &&
		name !== "." &&
		name !== ".." &&
		!/[\\:\0\r\n]|[. ]$/.test(name) &&
		!/^\.?tengen2?(data)?([._-]|$)/i.test(name)
	);
}

async function readBundle(path: string) {
	const { root } = parse(path);
	const parts = path.slice(root.length).split(sep);
	if (
		!isAbsolute(path) ||
		resolve(path) !== path ||
		!parts.every(safeSegment) ||
		(process.platform === "win32" && (!/^[a-z]:\\$/i.test(root) || parts.some((name) => /~\d+(?:\.|$)/.test(name))))
	)
		throw new Error("Invalid helper asset path");
	let directory = root;
	for (const part of parts.slice(0, -1)) {
		directory = join(directory, part);
		if (!(await lstat(directory)).isDirectory()) throw new Error("Invalid helper asset directory");
	}
	const before = await lstat(path, { bigint: true });
	if (!before.isFile() || before.nlink !== 1n || !before.size) throw new Error("Invalid helper asset");
	const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
	try {
		const file = await handle.stat({ bigint: true });
		if (!file.isFile() || file.dev !== before.dev || file.ino !== before.ino || file.nlink !== 1n)
			throw new Error("Changed helper asset");
		const data = await handle.readFile();
		const after = await lstat(path, { bigint: true });
		if (
			after.dev !== before.dev ||
			after.ino !== before.ino ||
			after.nlink !== 1n ||
			after.ctimeNs !== before.ctimeNs ||
			BigInt(data.length) !== before.size
		)
			throw new Error("Changed helper asset");
		return data;
	} finally {
		await handle.close();
	}
}

export function resolveSshHelperTarget(platform: RemotePlatform): SshHelperTarget | undefined {
	const os = /^linux$/i.test(platform.os) ? "linux" : /^darwin$/i.test(platform.os) ? "darwin" : undefined;
	const arch = /^(x86_64|amd64)$/i.test(platform.arch)
		? "amd64"
		: /^(aarch64|arm64)$/i.test(platform.arch)
			? "arm64"
			: undefined;
	return os && arch ? { os, arch } : undefined;
}

/**
 * 把 helper 送到远端并连上它；任何一步不成就返回 undefined，调用方走 `ssh exec` 的降级路径。
 *
 * 安装目录按协议版本隔离；已有同名文件只能复用一致的随包字节，绝不覆盖未知版本。
 */
export async function connectSshHelper(
	connection: SshConnection,
	options: ConnectSshHelperOptions,
	lifetime?: AbortSignal,
): Promise<SshHelperClient | undefined> {
	const note = (message: string): void => options.onDiagnostic?.(`[ssh-helper] ${connection.host.label}: ${message}`);
	try {
		const platform = await connection.probePlatform();
		const target = resolveSshHelperTarget(platform);
		if (!target) {
			note("unsupported remote platform; using ssh exec");
			return undefined;
		}
		const localPath = options.resolveBinary(target);
		if (!localPath) {
			note(`no helper build for ${target.os}-${target.arch}; using ssh exec`);
			return undefined;
		}
		const binary = await readBundle(localPath);
		const digest = createHash("sha256").update(binary).digest("hex");
		const home = await connection.resolveHomeDirectory();
		if (!home.startsWith("/") || !home.slice(1).split("/").every(safeSegment)) throw new Error("Invalid helper home");
		const command = (phase: "inspect" | "install" | "serve") =>
			buildHelperCommand(home, HELPER_PROTOCOL_VERSION, platform.statFlavor, digest, phase);
		const current = await connection[runHelperDeployment](command("inspect"));
		if (current === "missing") {
			if ((await connection[runHelperDeployment](command("install"), binary)) !== digest)
				throw new Error("Unverified helper upload");
			note(`installed helper ${HELPER_PROTOCOL_VERSION} (${target.os}-${target.arch})`);
		} else if (current !== digest) throw new Error("Unverified helper installation");

		const client = SshHelperClient.attach((feed) => {
			const channel = connection.openChannel(command("serve"), feed);
			if (!channel) throw new Error("this SSH runner cannot hold a channel open");
			return channel;
		});
		try {
			// 从握手开始接管，不能等到 hello 返回后才监听撤销。
			lifetime?.throwIfAborted();
			if (lifetime) {
				const close = () => client.close();
				lifetime.addEventListener("abort", close, { once: true });
				client.onClose(() => lifetime.removeEventListener("abort", close));
			}
			const hello = await withTimeout(
				client.call<SshHelperHello>("hello"),
				options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS,
			);
			if (client.isClosed || hello?.product !== "pi-square" || !isCompatibleHelperVersion(hello.protocolVersion))
				throw new Error("Unexpected helper product or protocol");
			return client;
		} catch (error) {
			client.close();
			throw error;
		}
	} catch (error) {
		if (!lifetime?.aborted)
			note(`unavailable (${error instanceof Error ? error.message : String(error)}); using ssh exec`);
		return undefined;
	}
}

function withTimeout<Value>(promise: Promise<Value>, timeoutMs: number): Promise<Value> {
	return new Promise<Value>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`no handshake within ${timeoutMs}ms`)), timeoutMs);
		timer.unref?.();
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error: unknown) => {
				clearTimeout(timer);
				reject(error instanceof Error ? error : new Error(String(error)));
			},
		);
	});
}
