import { randomUUID } from "node:crypto";
import { copyFile, lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getPiSquareHomePath } from "@pi-square/action-rpc";
import type { PluginPutBlobInput, PluginStoredBlob, PluginStoredBlobRef } from "@pi-square-lab/plugin-sdk";
import { openManagedPreviewFile } from "../filesystem/managed-preview-file.js";

export type PluginStorageEncoding = "utf8" | "base64";
export interface PluginStorageWrite {
	path: string;
	data: string;
	encoding: PluginStorageEncoding;
}
export type PluginStorageCommitEntry = ({ type: "write" } & PluginStorageWrite) | { type: "remove"; path: string };
export interface PluginStorageSnapshot {
	revision: string;
	files: Record<string, string | null>;
}

export class PluginStorageConflictError extends Error {
	readonly name = "PluginStorageConflictError";
}

interface BlobMetadata {
	mimeType: string;
	path: string;
}
interface StorageFileEntry {
	objectId: string;
	sizeBytes: number;
	modifiedAt: number;
}
interface StorageManifest {
	schemaVersion: 1;
	revision: string;
	files: Record<string, StorageFileEntry>;
}
export interface PluginBlobFile {
	path: string;
	mimeType: string;
	sizeBytes: number;
}

const SAFE_SEGMENT = /^[a-zA-Z0-9._-]+$/;
const storageLocks = new Map<string, Promise<void>>();

function assertPluginId(pluginId: string): void {
	if (!SAFE_SEGMENT.test(pluginId) || pluginId === "." || pluginId === "..") throw new Error("Invalid plugin id");
}
function pluginRoot(pluginId: string): string {
	assertPluginId(pluginId);
	return join(getPiSquareHomePath(), "plugin-data", pluginId);
}
function storageMetaRoot(pluginId: string): string {
	return join(pluginRoot(pluginId), ".storage");
}
function storageHeadPath(pluginId: string): string {
	return join(storageMetaRoot(pluginId), "HEAD");
}
function storageRevisionPath(pluginId: string, revision: string): string {
	if (!SAFE_SEGMENT.test(revision)) throw new Error("Invalid storage revision");
	return join(storageMetaRoot(pluginId), "revisions", `${revision}.json`);
}
function storageObjectPath(pluginId: string, objectId: string): string {
	if (!SAFE_SEGMENT.test(objectId)) throw new Error("Invalid storage object");
	return join(storageMetaRoot(pluginId), "objects", `${objectId}.bin`);
}
async function inspectPath(path: string) {
	try {
		return await lstat(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

// 不跟随指向其他命名空间或旧数据目录的链接，也不枚举插件目录里的散文件。
async function checkDirectories(pluginId: string, children: string[]) {
	const root = pluginRoot(pluginId);
	for (const path of [dirname(root), root, ...children.map((name) => join(root, name))]) {
		const entry = await inspectPath(path);
		if (entry && !entry.isDirectory()) throw new Error("Invalid plugin storage directory");
	}
}

async function inspectFile(path: string) {
	const entry = await inspectPath(path);
	if (entry && (!entry.isFile() || entry.nlink !== 1)) throw new Error("Invalid plugin storage file");
	return entry;
}

async function withStorageLock<T>(pluginId: string, operation: () => Promise<T>): Promise<T> {
	const previous = storageLocks.get(pluginId) ?? Promise.resolve();
	let release!: () => void;
	const current = new Promise<void>((resolveRelease) => {
		release = resolveRelease;
	});
	const queued = previous.then(() => current);
	storageLocks.set(pluginId, queued);
	await previous;
	try {
		return await operation();
	} finally {
		release();
		if (storageLocks.get(pluginId) === queued) storageLocks.delete(pluginId);
	}
}
function normalizeStoragePath(path: string): string {
	const normalized = path.replaceAll("\\", "/");
	if (
		!normalized ||
		normalized.includes("\0") ||
		normalized.startsWith("/") ||
		/^[a-zA-Z]:\//.test(normalized) ||
		normalized.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
	)
		throw new Error("Invalid plugin storage path");
	if (normalized === ".storage" || normalized.startsWith(".storage/"))
		throw new Error("Plugin storage metadata path is reserved");
	return normalized;
}
function mediaUrl(path: string, mimeType: string): string {
	return `pi-square-media://local/stream?path=${encodeURIComponent(path)}&mime=${encodeURIComponent(mimeType)}`;
}
async function atomicWrite(path: string, data: string | Uint8Array): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	const temporaryPath = `${path}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporaryPath, data);
		await rename(temporaryPath, path);
	} finally {
		await rm(temporaryPath, { force: true });
	}
}
async function atomicCopy(sourcePath: string, targetPath: string): Promise<void> {
	await mkdir(dirname(targetPath), { recursive: true });
	const temporaryPath = `${targetPath}.${randomUUID()}.tmp`;
	try {
		await copyFile(sourcePath, temporaryPath);
		await rename(temporaryPath, targetPath);
	} finally {
		await rm(temporaryPath, { force: true });
	}
}
async function readManifest(pluginId: string): Promise<StorageManifest> {
	await checkDirectories(pluginId, [".storage", ".storage/revisions", ".storage/objects"]);
	const headPath = storageHeadPath(pluginId);
	if (!(await inspectFile(headPath))) {
		// 仅新建空清单；失去 HEAD 的已有库不能被当作新库覆盖或清理。
		if (await inspectPath(storageMetaRoot(pluginId))) throw new Error("Plugin storage HEAD is missing");
		const revision = randomUUID();
		const manifest: StorageManifest = { schemaVersion: 1, revision, files: {} };
		await atomicWrite(storageRevisionPath(pluginId, revision), JSON.stringify(manifest));
		await atomicWrite(headPath, revision);
		return manifest;
	}
	const revision = (await readFile(headPath, "utf8")).trim();
	if (!revision) throw new Error("Plugin storage HEAD is empty");
	const path = storageRevisionPath(pluginId, revision);
	await inspectFile(path);
	const manifest = JSON.parse(await readFile(path, "utf8")) as StorageManifest;
	if (
		manifest?.schemaVersion !== 1 ||
		manifest.revision !== revision ||
		!manifest.files ||
		typeof manifest.files !== "object" ||
		Array.isArray(manifest.files)
	)
		throw new Error("Invalid plugin storage manifest");
	return manifest;
}
function decodeStorageData(data: string, encoding: PluginStorageEncoding): Buffer {
	return encoding === "base64" ? Buffer.from(data, "base64") : Buffer.from(data, "utf8");
}
function encodeStorageData(data: Buffer, encoding: PluginStorageEncoding): string {
	return encoding === "base64" ? data.toString("base64") : data.toString("utf8");
}

async function pruneStorageHistory(
	pluginId: string,
	current: StorageManifest,
	previous: StorageManifest,
): Promise<void> {
	const retainedRevisions = new Set([current.revision, previous.revision]);
	const retainedObjects = new Set(
		[...Object.values(current.files), ...Object.values(previous.files)].map((entry) => entry.objectId),
	);
	for (const entry of await readdir(join(storageMetaRoot(pluginId), "revisions"), { withFileTypes: true })) {
		if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
		const revision = entry.name.slice(0, -".json".length);
		if (!retainedRevisions.has(revision)) await rm(join(storageMetaRoot(pluginId), "revisions", entry.name));
	}
	for (const entry of await readdir(join(storageMetaRoot(pluginId), "objects"), { withFileTypes: true })) {
		if (!entry.isFile() || !entry.name.endsWith(".bin")) continue;
		const objectId = entry.name.slice(0, -".bin".length);
		if (!retainedObjects.has(objectId)) await rm(join(storageMetaRoot(pluginId), "objects", entry.name));
	}
}
export async function commitPluginStorage(
	pluginId: string,
	entries: readonly PluginStorageCommitEntry[],
	expectedRevision?: string,
): Promise<{ revision: string; changedPaths: string[] }> {
	return withStorageLock(pluginId, async () => {
		if (entries.length === 0 || entries.length > 128)
			throw new Error("Plugin storage commit must contain between 1 and 128 changes");
		const manifest = await readManifest(pluginId);
		if (expectedRevision !== undefined && expectedRevision !== manifest.revision)
			throw new PluginStorageConflictError(
				`Plugin storage revision conflict: expected ${expectedRevision}, current ${manifest.revision}`,
			);
		const normalized = entries.map((entry) => ({ ...entry, path: normalizeStoragePath(entry.path) }));
		const paths = new Set<string>();
		for (const entry of normalized) {
			if (paths.has(entry.path)) throw new Error("Duplicate plugin storage commit path");
			paths.add(entry.path);
		}
		const files = { ...manifest.files };
		for (const entry of normalized) {
			if (entry.type === "remove") {
				delete files[entry.path];
				continue;
			}
			const objectId = randomUUID();
			const bytes = decodeStorageData(entry.data, entry.encoding);
			await atomicWrite(storageObjectPath(pluginId, objectId), bytes);
			files[entry.path] = { objectId, sizeBytes: bytes.byteLength, modifiedAt: Date.now() };
		}
		const revision = randomUUID();
		const nextManifest: StorageManifest = { schemaVersion: 1, revision, files };
		await atomicWrite(storageRevisionPath(pluginId, revision), JSON.stringify(nextManifest));
		await atomicWrite(storageHeadPath(pluginId), revision);
		await pruneStorageHistory(pluginId, nextManifest, manifest).catch(() => undefined);
		return { revision, changedPaths: normalized.map((entry) => entry.path) };
	});
}
export async function readPluginStorageSnapshot(
	pluginId: string,
	paths: readonly string[],
	encoding: PluginStorageEncoding = "utf8",
): Promise<PluginStorageSnapshot> {
	return withStorageLock(pluginId, async () => {
		const manifest = await readManifest(pluginId);
		const files: Record<string, string | null> = {};
		for (const rawPath of paths) {
			const path = normalizeStoragePath(rawPath);
			const entry = manifest.files[path];
			if (!entry) {
				files[path] = null;
				continue;
			}
			const object = storageObjectPath(pluginId, entry.objectId);
			await inspectFile(object);
			files[path] = encodeStorageData(await readFile(object), encoding);
		}
		return { revision: manifest.revision, files };
	});
}
export async function listPluginFiles(pluginId: string, prefix = ""): Promise<string[]> {
	return withStorageLock(pluginId, async () => {
		const manifest = await readManifest(pluginId);
		const normalizedPrefix = prefix ? normalizeStoragePath(prefix).replace(/\/$/, "") : "";
		return Object.keys(manifest.files)
			.filter((path) => !normalizedPrefix || path === normalizedPrefix || path.startsWith(`${normalizedPrefix}/`))
			.sort();
	});
}
export async function readPluginFile(
	pluginId: string,
	path: string,
	encoding: PluginStorageEncoding,
): Promise<string | null> {
	return (await readPluginStorageSnapshot(pluginId, [path], encoding)).files[normalizeStoragePath(path)] ?? null;
}
export async function writePluginFile(
	pluginId: string,
	path: string,
	data: string,
	encoding: PluginStorageEncoding,
): Promise<{ revision: string; changedPaths: string[] }> {
	return commitPluginStorage(pluginId, [{ type: "write", path, data, encoding }]);
}

function blobRelativePath(id: string): string {
	if (!SAFE_SEGMENT.test(id) || id === "." || id === "..") throw new Error("Invalid blob id");
	return `blobs/${id}.blob`;
}

async function readBlobMetadata(pluginId: string, id: string): Promise<BlobMetadata> {
	assertPluginId(pluginId);
	const path = blobRelativePath(id);
	const { handle, size } = await openManagedPreviewFile(["plugin-data", pluginId, "blob-metadata", `${id}.json`]);
	try {
		if (size > 16 * 1024) throw new Error("Oversized blob metadata");
		const metadata: unknown = JSON.parse(await handle.readFile("utf8"));
		if (
			!metadata ||
			typeof metadata !== "object" ||
			!("mimeType" in metadata) ||
			typeof metadata.mimeType !== "string" ||
			!("path" in metadata) ||
			metadata.path !== path ||
			"extension" in metadata
		)
			throw new Error("Invalid blob metadata");
		return { path, mimeType: metadata.mimeType };
	} finally {
		await handle.close();
	}
}

/** Blob 与版本化逻辑文件分开存储，只有当前元数据才能授权读取、覆盖或删除原文件。 */
async function inspectBlob(pluginId: string, id: string) {
	const relativePath = blobRelativePath(id);
	const root = pluginRoot(pluginId);
	await checkDirectories(pluginId, ["blob-metadata", "blobs"]);
	const metadataPath = join(root, "blob-metadata", `${id}.json`);
	const metadata = (await inspectFile(metadataPath)) ? await readBlobMetadata(pluginId, id) : undefined;
	const path = join(root, relativePath);
	const file = await inspectFile(path);
	return { path, relativePath, metadataPath, metadata, file };
}

async function storeBlob(
	pluginId: string,
	input: { id?: string; mimeType: string },
	write: (path: string) => Promise<void>,
): Promise<PluginStoredBlobRef> {
	return withStorageLock(pluginId, async () => {
		const id = input.id ?? randomUUID();
		const { path, relativePath, metadataPath, metadata, file } = await inspectBlob(pluginId, id);
		if (!metadata && file) throw new Error("Missing blob metadata");
		await write(path);
		const next: BlobMetadata = { mimeType: input.mimeType, path: relativePath };
		await atomicWrite(metadataPath, JSON.stringify(next, null, 2));
		return { id, url: mediaUrl(path, input.mimeType), mimeType: input.mimeType };
	});
}

export async function putPluginBlob(pluginId: string, input: PluginPutBlobInput): Promise<PluginStoredBlobRef> {
	return storeBlob(pluginId, input, (path) => atomicWrite(path, Buffer.from(input.data, "base64")));
}
export async function putPluginBlobFromFile(
	pluginId: string,
	input: { id?: string; path: string; mimeType: string },
): Promise<PluginStoredBlobRef> {
	return storeBlob(pluginId, input, (path) => atomicCopy(input.path, path));
}

export async function pluginBlobPreviewMime(pluginId: string, fileName: string): Promise<string> {
	if (!fileName.endsWith(".blob")) throw new Error("Invalid preview blob name");
	const metadata = await readBlobMetadata(pluginId, fileName.slice(0, -".blob".length));
	return metadata.mimeType.toLowerCase();
}

export async function readPluginBlob(pluginId: string, id: string): Promise<PluginStoredBlob | null> {
	const blob = await getPluginBlobFile(pluginId, id);
	if (!blob) return null;
	try {
		return { data: await readFile(blob.path, "base64"), mimeType: blob.mimeType };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}
export async function getPluginBlobRef(pluginId: string, id: string): Promise<PluginStoredBlobRef | null> {
	const blob = await getPluginBlobFile(pluginId, id);
	if (!blob) return null;
	return { id, url: mediaUrl(blob.path, blob.mimeType), mimeType: blob.mimeType };
}
export async function getPluginBlobFile(pluginId: string, id: string): Promise<PluginBlobFile | null> {
	const { path, file, metadata } = await inspectBlob(pluginId, id);
	if (!metadata || !file) return null;
	return { path, mimeType: metadata.mimeType, sizeBytes: file.size };
}

export async function deletePluginBlob(pluginId: string, id: string): Promise<void> {
	await withStorageLock(pluginId, async () => {
		const { path, metadataPath, metadata } = await inspectBlob(pluginId, id);
		if (!metadata) return;
		await rm(path, { force: true });
		await rm(metadataPath, { force: true });
	});
}
