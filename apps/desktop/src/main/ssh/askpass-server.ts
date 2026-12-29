import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { classifySshPrompt, type SshPromptKind } from "@pi-square/ssh-transport";

export interface SshPromptAnswer {
	readonly ok: boolean;
	readonly value?: string;
}

export interface SshAskpassRequest {
	readonly hostId: string;
	readonly kind: SshPromptKind;
	readonly prompt: string;
	/** 启动器的父进程即本次 ssh 认证轮次。 */
	readonly round?: number;
}

export type SshPromptResolver = (request: SshAskpassRequest, signal: AbortSignal) => Promise<SshPromptAnswer>;

export interface SshAskpassChannel {
	readonly socketPath: string;
	readonly token: string;
	close(): void;
}

/** 通道由连接独占，不允许客户端按 hostId 选择另一台主机的凭据。 */
export function createSshAskpassChannel(
	hostId: string,
	resolve: SshPromptResolver,
	onError: (error: Error) => void,
): SshAskpassChannel {
	const token = randomBytes(32).toString("hex");
	const directory = process.platform === "win32" ? undefined : mkdtempSync("/tmp/pi-square-ssh-");
	const socketPath = directory
		? join(directory, "askpass.sock")
		: `\\\\.\\pipe\\pi-square-ssh-${randomBytes(18).toString("hex")}`;
	const sockets = new Map<Socket, AbortController>();
	let closed = false;
	const server = createServer((socket) => {
		if (closed) return socket.destroy();
		const pending = new AbortController();
		sockets.set(socket, pending);
		socket.once("error", () => socket.destroy());
		socket.once("close", () => {
			pending.abort();
			sockets.delete(socket);
		});
		socket.setTimeout(10000, () => socket.destroy());
		let buffer = "";
		let handled = false;
		socket.setEncoding("utf8");
		socket.on("data", (chunk: string) => {
			if (handled) return socket.destroy();
			buffer += chunk;
			if (buffer.length > 64 * 1024) return socket.destroy();
			const newline = buffer.indexOf("\n");
			if (newline === -1) return;
			handled = true;
			socket.setTimeout(0);
			const reply = (answer: SshPromptAnswer): void => {
				if (!closed && !socket.destroyed) socket.end(`${JSON.stringify({ type: "answer", ...answer })}\n`);
			};
			const request = parseRequest(buffer.slice(0, newline), token, hostId);
			if (!request) return reply({ ok: false });
			void resolve(request, pending.signal).then(reply, () => reply({ ok: false }));
		});
	});
	const close = (): void => {
		if (closed) return;
		closed = true;
		for (const [socket, pending] of sockets) {
			pending.abort();
			socket.destroy();
		}
		server.close(() => {
			if (directory) rmSync(directory, { recursive: true, force: true });
		});
	};
	server.on("error", (error) => {
		close();
		onError(error);
	});
	server.listen(socketPath);
	server.unref();
	return { socketPath, token, close };
}

function parseRequest(line: string, token: string, hostId: string): SshAskpassRequest | undefined {
	let frame: unknown;
	try {
		frame = JSON.parse(line);
	} catch {
		return;
	}
	if (!frame || typeof frame !== "object") return;
	const message = frame as Record<string, unknown>;
	if (message.type !== "askpass" || typeof message.token !== "string" || Object.hasOwn(message, "hostId")) return;
	const received = Buffer.from(message.token);
	if (received.length !== token.length || !timingSafeEqual(received, Buffer.from(token))) return;
	const { parent, prompt, hint } = message;
	if (typeof parent !== "number" || !Number.isSafeInteger(parent) || parent < 1) return;
	if (typeof prompt !== "string" || !prompt || (hint !== undefined && typeof hint !== "string")) return;
	return { hostId, kind: classifySshPrompt(prompt, hint), prompt, round: parent };
}
