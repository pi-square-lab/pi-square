import { createHash } from "node:crypto";
import { join } from "node:path";
import { openCredentialDirectory, readStorageHomeId } from "@pi-square/action-rpc";
import { formatSshProjectUri, normalizeSshHostInput, type SshHost } from "@pi-square/ssh-transport";

// 只存认证目标和凭据引用，密码本身仍由系统保险库保管。不同于 Git 和渠道的登记目录。
const RECORD = `${createHash("sha256").update("pi-square.ssh-hosts/1").digest("hex")}.pi-square.credential.json`;

function invalid(): never {
	throw new Error("Invalid pi-square SSH registration");
}

export function normalizeSshRegistration(raw: unknown): SshHost {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return invalid();
	const input = raw as Record<string, unknown>;
	const { id, label, target, kind, source, port, identityFile, authMethod, credentialRef } = input;
	if (
		typeof id !== "string" ||
		typeof label !== "string" ||
		typeof target !== "string" ||
		target !== target.trim() ||
		(kind !== undefined && kind !== "ssh" && kind !== "wsl") ||
		(source !== "manual" && source !== "ssh-config")
	)
		return invalid();
	formatSshProjectUri(id, "/");
	if (kind === "wsl") return { id, ...normalizeSshHostInput({ kind, label, target }) };
	if (
		(port !== undefined && typeof port !== "number") ||
		(authMethod !== undefined && authMethod !== "password" && authMethod !== "key") ||
		(credentialRef !== undefined && (typeof credentialRef !== "string" || !credentialRef.trim())) ||
		(identityFile !== undefined &&
			(typeof identityFile !== "string" ||
				!identityFile.trim() ||
				identityFile
					.replaceAll("\\", "/")
					.split("/")
					.some((part) => /^\.?tengen2?(data)?([._-]|$)/i.test(part))))
	)
		return invalid();
	return { id, ...normalizeSshHostInput({ label, target, source, port, identityFile, authMethod, credentialRef }) };
}

function registrations(value: unknown): SshHost[] {
	if (!Array.isArray(value)) return invalid();
	const hosts = value.map(normalizeSshRegistration);
	if (new Set(hosts.map((host) => host.id)).size !== hosts.length) return invalid();
	return hosts;
}

/** 不扫描旧文件，不在读取时创建目录。已有登记失去归属时不能用空列表覆盖。 */
export function createSshHostRegistry(home: string) {
	const homeId = readStorageHomeId(home);
	const root = join(home, "desktop-app", "ssh");
	let directoryId: string | undefined;
	function open(create: boolean) {
		if (readStorageHomeId(home) !== homeId) return invalid();
		const directory = openCredentialDirectory(root, create && !directoryId);
		if (directoryId && directory?.id !== directoryId) return invalid();
		directoryId = directory?.id;
		const record = directory?.read(RECORD);
		if (
			record &&
			(record.product !== "pi-square" ||
				record.schemaVersion !== 1 ||
				record.homeId !== homeId ||
				record.directoryId !== directoryId)
		)
			return invalid();
		return { directory, hosts: record ? registrations(record.hosts) : [] };
	}
	return {
		read() {
			return open(false).hosts;
		},
		write(input: readonly SshHost[]) {
			const hosts = registrations(input);
			const { directory } = open(true);
			if (!directory) return invalid();
			directory.write(RECORD, { product: "pi-square", schemaVersion: 1, homeId, directoryId, hosts });
		},
	};
}
