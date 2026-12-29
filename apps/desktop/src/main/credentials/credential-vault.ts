import { createHash } from "node:crypto";
import { openCredentialDirectory } from "@pi-square/action-rpc";

type Directory = NonNullable<ReturnType<typeof openCredentialDirectory>>;

export interface CredentialRef {
	namespace: string;
	ownerId: string;
	name: string;
}

export interface CredentialMetadata {
	kind?: string;
	consumer?: string;
	expiresAt?: string;
}

export interface CredentialCryptography {
	readonly backend: string;
	isAvailable(): boolean;
	encrypt(plainText: string): string;
	decrypt(cipherText: string): string;
}

interface CredentialRecord {
	vaultId: string;
	schemaVersion: 1;
	ref: CredentialRef;
	backend: string;
	ciphertext: string;
	createdAt: string;
	updatedAt: string;
	metadata?: CredentialMetadata;
}

export interface CredentialEntry {
	ref: CredentialRef;
	value: string;
	metadata?: CredentialMetadata;
}

const RECORD_SUFFIX = ".pi-square.credential.json";
const REF_PART_MAX_LENGTH = 256;

export class CredentialVault {
	constructor(
		private readonly rootDirectory: string,
		private readonly cryptography: CredentialCryptography,
	) {}

	isAvailable(): boolean {
		return this.cryptography.isAvailable();
	}

	has(ref: CredentialRef): boolean {
		return this.readRecord(ref) !== undefined;
	}

	get(ref: CredentialRef): string | undefined {
		const record = this.readRecord(ref);
		if (!record) return undefined;
		this.assertAvailable();
		return this.cryptography.decrypt(record.ciphertext);
	}

	put(ref: CredentialRef, value: string, metadata?: CredentialMetadata): void {
		this.assertAvailable();
		const normalizedRef = normalizeCredentialRef(ref);
		const directory = this.directory(true);
		if (!directory) throw new Error("Missing credential directory");
		const existing = this.readRecord(normalizedRef, directory);
		const now = new Date().toISOString();
		const record: CredentialRecord = {
			vaultId: directory.id,
			schemaVersion: 1,
			ref: normalizedRef,
			backend: this.cryptography.backend,
			ciphertext: this.cryptography.encrypt(value),
			createdAt: existing?.createdAt ?? now,
			updatedAt: now,
			...(metadata === undefined ? {} : { metadata: { ...metadata } }),
		};
		directory.write(this.recordName(normalizedRef), { ...record });
	}

	remove(ref: CredentialRef): void {
		const directory = this.directory();
		if (directory && this.readRecord(ref, directory)) directory.remove(this.recordName(ref));
	}

	/** 只枚举引用，不要求解密后端可用。 */
	listRefs(namespace?: string): CredentialRef[] {
		return this.records(namespace).map(({ ref }) => ref);
	}

	list(namespace?: string): CredentialEntry[] {
		return this.records(namespace).map(({ ref, ciphertext, metadata }) => {
			this.assertAvailable();
			return { ref, value: this.cryptography.decrypt(ciphertext), ...(metadata && { metadata }) };
		});
	}

	private vaultId?: string;
	private directory(create = false) {
		const directory = openCredentialDirectory(this.rootDirectory, create && !this.vaultId);
		if (this.vaultId && directory?.id !== this.vaultId) throw new Error("Changed credential directory");
		this.vaultId = directory?.id;
		return directory;
	}

	private records(namespace?: string) {
		const directory = this.directory();
		if (!directory) return [];
		const records: CredentialRecord[] = [];
		for (const name of directory.list()) {
			const record = this.readNamed(directory, name);
			if (record && (namespace === undefined || record.ref.namespace === namespace)) records.push(record);
		}
		return records;
	}

	private readNamed(directory: Directory, name: string) {
		const value = directory.read(name);
		if (!value) return;
		const record = parseCredentialRecord(value);
		if (
			record.vaultId !== directory.id ||
			record.backend !== this.cryptography.backend ||
			this.recordName(record.ref) !== name
		)
			throw new Error("Credential record identity mismatch");
		return record;
	}

	private readRecord(ref: CredentialRef, directory = this.directory()): CredentialRecord | undefined {
		const normalized = normalizeCredentialRef(ref);
		if (!directory) return;
		const record = this.readNamed(directory, this.recordName(normalized));
		if (record && !sameCredentialRef(record.ref, normalized)) throw new Error("Credential record identity mismatch");
		return record;
	}

	private recordName(ref: CredentialRef): string {
		const id = credentialRefId(normalizeCredentialRef(ref));
		return `${createHash("sha256").update(id).digest("hex")}${RECORD_SUFFIX}`;
	}

	private assertAvailable(): void {
		if (!this.cryptography.isAvailable()) {
			throw new Error("Secure credential storage is unavailable");
		}
	}
}

function normalizeCredentialRef(ref: CredentialRef): CredentialRef {
	return {
		namespace: normalizeRefPart(ref.namespace, "namespace"),
		ownerId: normalizeRefPart(ref.ownerId, "ownerId"),
		name: normalizeRefPart(ref.name, "name"),
	};
}

function normalizeRefPart(value: string, fieldName: string): string {
	const normalized = value.trim();
	if (!normalized || normalized.length > REF_PART_MAX_LENGTH || /[\u0000-\u001f\u007f]/.test(normalized)) {
		throw new Error(`Invalid credential ${fieldName}`);
	}
	return normalized;
}

function credentialRefId(ref: CredentialRef): string {
	return JSON.stringify([ref.namespace, ref.ownerId, ref.name]);
}

function sameCredentialRef(left: CredentialRef, right: CredentialRef): boolean {
	return left.namespace === right.namespace && left.ownerId === right.ownerId && left.name === right.name;
}

function parseCredentialRecord(parsed: Partial<CredentialRecord>): CredentialRecord {
	if (
		typeof parsed.vaultId !== "string" ||
		parsed.schemaVersion !== 1 ||
		!parsed.ref ||
		typeof parsed.backend !== "string" ||
		typeof parsed.ciphertext !== "string" ||
		typeof parsed.createdAt !== "string" ||
		typeof parsed.updatedAt !== "string"
	) {
		throw new Error("Invalid credential record");
	}
	return {
		vaultId: parsed.vaultId,
		schemaVersion: 1,
		ref: normalizeCredentialRef(parsed.ref),
		backend: parsed.backend,
		ciphertext: parsed.ciphertext,
		createdAt: parsed.createdAt,
		updatedAt: parsed.updatedAt,
		...(parsed.metadata === undefined ? {} : { metadata: { ...parsed.metadata } }),
	};
}
