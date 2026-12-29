import { createHash } from "node:crypto";
import type { SshHost, SshPromptKind } from "@pi-square/ssh-transport";
import type { CredentialRef } from "../credentials/credential-vault.js";
import type { SshAskpassRequest, SshPromptAnswer } from "./askpass-server.js";

export const SSH_CREDENTIAL_NAMESPACE = "pi-square-ssh";

/**
 * 一条「本轮已用过存档」的标记最多留多久。
 *
 * 一轮认证里的两次提示只隔毫秒级，所以这个值只需要足够长到不误伤，同时给 Map 一个上界——
 * 标记按 ssh 进程号分桶，进程退出后没有任何事件通知我们去清理。
 */
const ROUND_TTL_MS = 10 * 60 * 1000;

export interface SshPromptUserRequest {
	readonly hostId: string;
	readonly hostLabel: string;
	readonly kind: SshPromptKind;
	readonly prompt: string;
	/** 提供「记住」选项吗。一次性验证码和确认类不提供。 */
	readonly rememberable: boolean;
	readonly gitOperation?: "fetch" | "pull" | "push";
}

export interface SshPromptUserAnswer {
	readonly ok: boolean;
	readonly value?: string;
	readonly remember?: boolean;
}

export interface SshPromptServiceDependencies {
	readonly resolveHost: (hostId: string) => SshHost | undefined;
	readonly readStoredSecret: (ref: CredentialRef) => string | undefined;
	readonly writeStoredSecret: (ref: CredentialRef, value: string) => void;
	readonly removeStoredSecret: (ref: CredentialRef) => void;
	/** 弹给用户。返回 ok=false 表示取消或拒绝。 */
	readonly askUser: (request: SshPromptUserRequest, signal?: AbortSignal) => Promise<SshPromptUserAnswer>;
	/** 取当前时间，仅供测试注入。 */
	readonly now?: () => number;
}

// hostId 只标识配置行，改用户、目标、端口或密钥时不能把同一份秘密交给新连接。
export function sshCredentialRef(host: SshHost, kind: SshPromptKind): CredentialRef {
	if (host.kind === "wsl") throw new Error("WSL does not use SSH credentials");
	const ownerId = createHash("sha256")
		.update(
			JSON.stringify([
				"pi-square.ssh/1",
				host.id,
				host.target,
				host.port,
				host.authMethod ?? "key",
				host.identityFile,
				host.source,
				host.credentialRef,
			]),
		)
		.digest("hex");
	return { namespace: SSH_CREDENTIAL_NAMESPACE, ownerId, name: kind };
}

// ProxyJump、多个私钥和任意 PAM 提示也能经过同一 askpass 通道。无法核对时仅允许手工回答。
function matchesCredential(host: SshHost, request: SshAskpassRequest): boolean {
	if (request.kind === "passphrase") {
		return !!host.identityFile && request.prompt.trimEnd() === `Enter passphrase for key '${host.identityFile}':`;
	}
	if (request.kind !== "password") return false;
	const login = /^([^\s@]+)@([^\s@]+)'s password:\s*$/.exec(request.prompt);
	return !!login && (host.target.includes("@") ? `${login[1]}@${login[2]}` : login[2]) === host.target;
}

/**
 * 回答 OpenSSH 的交互提示。
 *
 * 已保存的凭据**每轮认证只用一次**。OpenSSH 密码错了会连问三次，若每次都把同一个
 * 存着的密码递回去，用户看到的是「卡住然后失败」，完全看不出是存的密码过期了。
 * 所以同一轮里同一类提示第二次问过来时，一定转成问用户，并把那条失效的记录删掉。
 *
 * 「一轮」以发起提示的那个 `ssh` 进程为界（{@link SshAskpassRequest.round}），不是以
 * 应用的生命周期为界。早先按 hostId 分桶、靠连接状态回调来清空，而那个回调只有「测试
 * 连接」按钮才会触发——日常打开项目根本不走它。于是标记只增不减，同一次运行里的第二次
 * 提示必然落进「存档是错的」分支，把用户刚勾选「记住」存下的密码当场删掉。用户看到的
 * 就是「勾了记住，下次还是问我」。
 */
export class SshPromptService {
	/** 已经用过存档凭据的轮次，值是这条标记的过期时刻。 */
	private readonly usedStored = new Map<string, number>();

	constructor(private readonly dependencies: SshPromptServiceDependencies) {}

	resolve = async (request: SshAskpassRequest, signal?: AbortSignal): Promise<SshPromptAnswer> => {
		const host = this.dependencies.resolveHost(request.hostId);
		if (signal?.aborted || !host || host.id !== request.hostId || host.kind === "wsl") return { ok: false };
		const rememberable = matchesCredential(host, request);
		const ref = sshCredentialRef(host, request.kind);
		const key = `${ref.ownerId}:${request.kind}:${request.round ?? "unknown"}`;
		const now = (this.dependencies.now ?? Date.now)();
		this.pruneExpired(now);

		if (rememberable && !this.usedStored.has(key)) {
			const stored = this.dependencies.readStoredSecret(ref);
			if (stored !== undefined) {
				this.usedStored.set(key, now + ROUND_TTL_MS);
				return { ok: true, value: stored };
			}
		} else if (rememberable) {
			// 同一轮里又问了一次，说明刚才那条存档是错的。留着它只会让下次连接重复失败一遍。
			this.dependencies.removeStoredSecret(ref);
		}

		const answer = await this.dependencies.askUser(
			{
				hostId: request.hostId,
				hostLabel: host.label,
				kind: request.kind,
				prompt: request.prompt,
				rememberable,
			},
			signal,
		);
		if (!answer.ok || signal?.aborted) return { ok: false };
		const current = this.dependencies.resolveHost(request.hostId);
		if (!current || current.kind === "wsl" || sshCredentialRef(current, request.kind).ownerId !== ref.ownerId) {
			return { ok: false };
		}

		if (rememberable && answer.remember === true && answer.value !== undefined) {
			this.dependencies.writeStoredSecret(ref, answer.value);
			// 用户刚给的值这轮已经用掉了，别再从存档里取第二次。
			this.usedStored.set(key, now + ROUND_TTL_MS);
		}
		// 确认类提示没有值，答案完全由 ok 表达。
		return request.kind === "confirm" ? { ok: true } : { ok: true, value: answer.value ?? "" };
	};

	private pruneExpired(now: number): void {
		for (const [key, expiresAt] of this.usedStored) {
			if (expiresAt <= now) this.usedStored.delete(key);
		}
	}
}
