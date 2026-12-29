import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { SshTransportError } from "./errors.js";
import type { SshProcessRunner } from "./process-runner.js";
import { buildControlPath } from "./ssh-argv.js";
import { SshConnection, type SshConnectionOptions } from "./ssh-connection.js";
import { isWslHost, type SshConnectionStatus, type SshHost } from "./ssh-host.js";
import { WslConnection } from "./wsl-connection.js";

export interface SshConnectionManagerOptions {
	readonly runner: SshProcessRunner;
	/**
	 * ControlMaster socket 所在目录。必须短，见 {@link buildControlPath}。
	 *
	 * 不给就不复用连接：本机的 ssh 不支持时（Windows 自带的 OpenSSH）只能这样。
	 */
	readonly controlDirectory?: string;
	/** 查主机。返回 undefined 表示这台主机已经被用户删掉。 */
	readonly resolveHost: (hostId: string) => SshHost | undefined;
	/**
	 * 传给 ssh 子进程的额外环境变量。
	 *
	 * 按 hostId 生成而不是全局共享一份：askpass 要靠环境变量知道这次提示属于哪台主机，
	 * 才能取对凭据、也才能在弹窗里说清是谁在要口令。
	 */
	readonly resolveEnv?: (hostId: string, lifetime: AbortSignal) => Readonly<Record<string, string>> | undefined;
	/** 远端 helper 的部署方式，透传给每条连接。不给就始终走 `ssh exec`。 */
	readonly helper?: SshConnectionOptions["helper"];
	/** 诊断钩子，透传给每条连接。见 {@link SshConnectionOptions.onTrace}。 */
	readonly onTrace?: SshConnectionOptions["onTrace"];
	readonly onStatusChanged?: (hostId: string, status: SshConnectionStatus) => void;
}

/**
 * hostId 用于查找，不是连接所有权。每个登记快照只在本次挂接期内复用一条连接。
 */
interface Binding {
	readonly host: SshHost;
	readonly connection: SshConnection;
	readonly lifetime: AbortController;
	readonly controlPath?: string;
}

export class SshConnectionManager {
	private readonly connections = new Map<string, Binding>();
	private readonly probes = new Map<string, symbol>();
	private readonly statuses = new Map<string, SshConnectionStatus>();

	constructor(private readonly options: SshConnectionManagerOptions) {}

	getStatus(hostId: string): SshConnectionStatus {
		return this.statuses.get(hostId) ?? "disconnected";
	}

	/**
	 * 取这台主机的连接。
	 *
	 * 主机不存在时抛而不是返回 null：调用点全是「对远程项目做一次操作」，拿不到连接
	 * 只能是失败，返回空值只会让调用方多写一条本不该存在的回退分支。
	 */
	connection(hostId: string): SshConnection {
		const existing = this.connections.get(hostId);
		let current: SshHost | undefined;
		try {
			current = this.options.resolveHost(hostId);
		} catch (error) {
			if (existing) this.invalidate(hostId);
			throw error;
		}
		if (!current || current.id !== hostId || (existing && !isDeepStrictEqual(current, existing.host))) {
			// 不把对旧登记发起的调用自动改投新机；下次显式取连接时才允许新建。
			if (existing) this.invalidate(hostId);
			throw new SshTransportError(`Unknown or changed SSH host: ${hostId}`, hostId, "");
		}
		if (existing) return existing.connection;
		const host = Object.freeze({ ...current });
		const lifetime = new AbortController();
		const controlPath =
			!isWslHost(host) && this.options.controlDirectory !== undefined
				? buildControlPath(this.options.controlDirectory, randomUUID())
				: undefined;
		try {
			const env = !isWslHost(host) ? this.options.resolveEnv?.(hostId, lifetime.signal) : undefined;
			if (env && !isDeepStrictEqual(this.options.resolveHost(hostId), host)) {
				throw new SshTransportError(`Changed SSH host: ${hostId}`, hostId, "");
			}
			const connection = isWslHost(host)
				? new WslConnection({ id: host.id, label: host.label, distro: host.target }, { lifetime: lifetime.signal })
				: new SshConnection(host, {
						runner: this.options.runner,
						controlPath,
						lifetime: lifetime.signal,
						env: env && Object.freeze({ ...env }),
						onTrace: this.options.onTrace,
						helper: this.options.helper,
					});
			this.connections.set(hostId, { host, connection, lifetime, controlPath });
			return connection;
		} catch (error) {
			// 认证环境可能已经打开提示通道，但绑定尚未登记，invalidate 还查不到它。
			lifetime.abort();
			throw error;
		}
	}

	/** 连通性探测。成功即把状态置为 connected，失败按 ADR-0124 置为 unverifiable。 */
	async probe(hostId: string, signal?: AbortSignal): Promise<SshConnectionStatus> {
		const probe = Symbol();
		this.probes.set(hostId, probe);
		this.setStatus(hostId, "connecting");
		try {
			if (this.probes.get(hostId) !== probe) return "unverifiable";
			const connection = this.connection(hostId);
			await connection.probePlatform(signal);
			// 同一代也可能有多个并行探测；旧结果既不能覆盖状态，也不能代表新请求成功。
			if (this.probes.get(hostId) !== probe || this.connection(hostId) !== connection) return "unverifiable";
			signal?.throwIfAborted();
			this.setStatus(hostId, "connected");
			return "connected";
		} catch {
			if (this.probes.get(hostId) === probe) this.setStatus(hostId, "unverifiable");
			return "unverifiable";
		} finally {
			if (this.probes.get(hostId) === probe) this.probes.delete(hostId);
		}
	}

	/** 主机配置变更或被删除时调用，丢弃缓存的连接与平台信息。 */
	invalidate(hostId: string): void {
		const binding = this.connections.get(hostId);
		this.connections.delete(hostId);
		this.probes.delete(hostId);
		binding?.lifetime.abort();
		this.setStatus(hostId, "disconnected");
		if (binding?.controlPath) {
			// 只以原 socket 请求退出，不读用户 ssh 配置、重用口令或建立远程会话。
			// master 可能已退出；清理失败仍由 ControlPersist 到期，下一代绝不复用该路径。
			void this.options.runner
				.run({
					argv: [
						"-F",
						"none",
						"-o",
						`ControlPath=${binding.controlPath}`,
						"-O",
						"exit",
						"--",
						binding.host.target,
					],
					timeoutMs: 5_000,
				})
				.catch(() => undefined);
		}
	}

	private setStatus(hostId: string, status: SshConnectionStatus): void {
		if (this.statuses.get(hostId) === status) return;
		this.statuses.set(hostId, status);
		this.options.onStatusChanged?.(hostId, status);
	}
}
