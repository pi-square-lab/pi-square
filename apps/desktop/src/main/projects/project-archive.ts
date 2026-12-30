import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import AdmZip from "adm-zip";
import { dialog } from "electron";
import { readDesktopConfig, updateDesktopConfig } from "../config/desktop-config-store.js";
import { inspectSessionPath } from "../conversations/session-directory-protection.js";
import { allowProjectRoot } from "../filesystem/filesystem-service.js";
import { mainT } from "../i18n/index.js";
import { getAppLogger } from "../logger.js";
import { isPortableProjectEntry, isPortableProjectName, isSessionArchivePath } from "./project-archive-sessions.js";

const log = getAppLogger("project-export");

// ─── Manifest format ───
//
// Bumping `VERSION` requires deciding whether older zips are still importable.
// Today we accept exactly v1; future versions should be additive when possible.

const MANIFEST_NAME = "_pi-square-export.json";
const MANIFEST_FORMAT = "pi-square-project-export";
const MANIFEST_VERSION = 1;

type SupportedProjectType = "normal" | "batch";

interface ExportManifest {
	format: typeof MANIFEST_FORMAT;
	version: number;
	type: SupportedProjectType;
	name: string;
	/** v1 来源信息。导入时不得据此改写文件或恢复会话。 */
	originalPath: string;
	/** Top-level directory name inside the zip that holds the project payload. */
	rootDir: string;
	exportedAt: number;
}

// ─── Result types (shape mirrored in preload api.ts) ───

export interface ExportProjectResult {
	/** False when the user cancelled the native save dialog. */
	saved: boolean;
	zipPath?: string;
}

export interface ImportProjectResult {
	path: string;
	name: string;
	type: SupportedProjectType;
	/** For batch projects: items[].sourcePath that no longer exist on disk. */
	missingSources?: string[];
}

export class ProjectExportError extends Error {
	constructor(
		readonly code:
			| "unsupported-type"
			| "invalid-zip"
			| "unsupported-zip"
			| "incompatible-version"
			| "extract-failed"
			| "user-cancelled",
		message: string,
	) {
		super(message);
		this.name = "ProjectExportError";
	}
}

// ─── Helpers ───

async function inspectArchivePath(path: string, kind: "file" | "directory") {
	if (isSessionArchivePath(path)) return "unsafe" as const;
	return inspectSessionPath(path, kind);
}

function addDirectoryToZip(zip: AdmZip, sourceDir: string, zipDir: string): void {
	for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
		// Skip symlinks for safety (could point outside project dir, surprise users).
		if (entry.isSymbolicLink()) continue;
		const sourcePath = join(sourceDir, entry.name);
		const zipRelative = zipDir ? `${zipDir}/${entry.name}` : entry.name;
		let checked: Buffer | undefined;
		if (
			!isPortableProjectEntry(zipRelative, entry.isDirectory(), () => {
				checked = readFileSync(sourcePath);
				return checked;
			})
		)
			throw new ProjectExportError("unsupported-type", mainT("projectArchive.exportUnavailable"));
		if (entry.isDirectory()) {
			addDirectoryToZip(zip, sourcePath, zipRelative);
			continue;
		}
		if (!entry.isFile()) continue;
		// 状态文件必须打包被核验的那份字节，不能在检查后重新读取。
		if (checked) zip.addFile(zipRelative, checked);
		else zip.addLocalFile(sourcePath, zipDir);
	}
}

/**
 * Resolve a unique target directory under workspace by appending `-2`, `-3`...
 * if a name collision exists either on disk or in the desktop-config registry.
 */
async function resolveUniqueProjectDir(
	workspacePath: string,
	baseName: string,
	knownPaths: Set<string>,
): Promise<{ projectDir: string; name: string }> {
	let candidateName = baseName;
	let counter = 2;
	while (true) {
		const projectDir = join(workspacePath, candidateName);
		const taken = existsSync(projectDir) || knownPaths.has(projectDir);
		if (!taken) return { projectDir, name: candidateName };
		candidateName = `${baseName}-${counter}`;
		counter += 1;
	}
}

function ensureSafeExtractionPath(targetRoot: string, entryName: string): string {
	const dest = resolve(targetRoot, entryName);
	const root = resolve(targetRoot);
	if (dest !== root && !dest.startsWith(root + sep)) {
		throw new ProjectExportError("invalid-zip", mainT("projectArchive.invalidEntry", { path: entryName }));
	}
	return dest;
}

function readManifest(zip: AdmZip): ExportManifest {
	const entry = zip.getEntry(MANIFEST_NAME);
	if (!entry) {
		throw new ProjectExportError("unsupported-zip", mainT("projectArchive.invalidArchive"));
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(entry.getData().toString("utf-8"));
	} catch {
		throw new ProjectExportError("unsupported-zip", mainT("projectArchive.invalidArchive"));
	}
	if (!parsed || typeof parsed !== "object" || (parsed as Record<string, unknown>).format !== MANIFEST_FORMAT) {
		throw new ProjectExportError("unsupported-zip", mainT("projectArchive.invalidArchive"));
	}
	const m = parsed as Partial<ExportManifest> & Record<string, unknown>;
	if (m.version !== MANIFEST_VERSION) {
		throw new ProjectExportError(
			"incompatible-version",
			mainT("projectArchive.invalidVersion", { version: String(m.version) }),
		);
	}
	if (m.type !== "normal" && m.type !== "batch") {
		throw new ProjectExportError("unsupported-type", mainT("projectArchive.invalidType", { type: String(m.type) }));
	}
	if (
		typeof m.name !== "string" ||
		!isPortableProjectName(m.name) ||
		typeof m.rootDir !== "string" ||
		!isPortableProjectName(m.rootDir)
	) {
		throw new ProjectExportError("unsupported-zip", mainT("projectArchive.invalidArchive"));
	}
	return {
		format: MANIFEST_FORMAT,
		version: m.version,
		type: m.type,
		name: m.name,
		originalPath: typeof m.originalPath === "string" ? m.originalPath : "",
		rootDir: m.rootDir,
		exportedAt: typeof m.exportedAt === "number" ? m.exportedAt : 0,
	};
}

// 外部来源只报告缺失，不改写项目元数据，也不探测旧产品目录。
async function collectMissingBatchSources(projectDir: string): Promise<string[]> {
	const parsed = await readProjectMeta(projectDir);
	if (parsed?.type !== "batch" || !Array.isArray(parsed.items)) return [];
	const missing: string[] = [];
	for (const item of parsed.items as Array<Record<string, unknown>>) {
		const sourcePath = item?.sourcePath;
		if (typeof sourcePath !== "string" || !sourcePath) continue;
		// 来源是用户选择的外部目录，失效或无法核实时保留原引用，由用户重新选择。
		const source = await inspectArchivePath(sourcePath, "directory").catch(() => "unsafe");
		if (typeof source === "string") missing.push(sourcePath);
	}
	return missing;
}

// ─── Export ───

export async function handleExport(projectDir: string): Promise<ExportProjectResult> {
	const root = await inspectArchivePath(projectDir, "directory");
	if (root === "unsafe" || !isPortableProjectName(basename(projectDir)))
		throw new ProjectExportError("unsupported-type", mainT("projectArchive.exportUnavailable"));
	if (root === "missing") {
		throw new ProjectExportError("invalid-zip", mainT("projectArchive.missing", { path: projectDir }));
	}
	const meta = await readProjectMeta(projectDir);
	const type = meta?.type === "batch" ? "batch" : "normal";
	if (meta?.type === "flowing") {
		throw new ProjectExportError("unsupported-type", mainT("projectArchive.unsupported"));
	}

	const projectName = basename(projectDir);
	const saveResult = await dialog.showSaveDialog({
		title: mainT("projectArchive.saveTitle"),
		defaultPath: `${projectName}.pi-square.zip`,
		filters: [{ name: mainT("projectArchive.format"), extensions: ["zip"] }],
	});
	if (saveResult.canceled || !saveResult.filePath) {
		return { saved: false };
	}

	if ((await inspectArchivePath(saveResult.filePath, "file")) === "unsafe")
		throw new ProjectExportError("unsupported-type", mainT("projectArchive.exportUnavailable"));
	const zip = new AdmZip();
	const manifest: ExportManifest = {
		format: MANIFEST_FORMAT,
		version: MANIFEST_VERSION,
		type,
		name: projectName,
		originalPath: projectDir,
		rootDir: projectName,
		exportedAt: Date.now(),
	};
	zip.addFile(MANIFEST_NAME, Buffer.from(JSON.stringify(manifest, null, 2), "utf-8"));
	addDirectoryToZip(zip, projectDir, projectName);
	zip.writeZip(saveResult.filePath);

	log.info(`exported ${type} project ${projectName} → ${saveResult.filePath}`);
	return { saved: true, zipPath: saveResult.filePath };
}

// ─── Import ───

export async function handleImport(): Promise<ImportProjectResult | null> {
	const open = await dialog.showOpenDialog({
		title: mainT("projectArchive.openTitle"),
		properties: ["openFile"],
		filters: [{ name: mainT("projectArchive.format"), extensions: ["zip"] }],
	});
	if (open.canceled || open.filePaths.length === 0) return null;
	const zipPath = open.filePaths[0];

	if (typeof (await inspectArchivePath(zipPath, "file")) === "string")
		throw new ProjectExportError("unsupported-zip", mainT("projectArchive.invalidArchive"));
	let zip: AdmZip;
	try {
		zip = new AdmZip(zipPath);
	} catch {
		throw new ProjectExportError("unsupported-zip", mainT("projectArchive.invalidArchive"));
	}

	const manifest = readManifest(zip);

	const config = await readDesktopConfig();
	if ((await inspectArchivePath(config.workspacePath, "directory")) === "unsafe")
		throw new ProjectExportError("unsupported-zip", mainT("projectArchive.importUnavailable"));
	const knownPaths = new Set<string>();
	for (const p of config.projects) knownPaths.add(p.path);
	for (const p of config.archivedProjects) knownPaths.add(p.path);

	const { projectDir, name } = await resolveUniqueProjectDir(config.workspacePath, manifest.name, knownPaths);

	// Validate every entry stays under projectDir BEFORE extracting anything,
	// so a malicious zip can't leave debris.
	const rootPrefix = `${manifest.rootDir}/`;
	const entries = zip.getEntries();
	const payload = new Map<string, AdmZip.IZipEntry>();
	for (const entry of entries) {
		if (entry.entryName === MANIFEST_NAME || entry.entryName === rootPrefix) continue;
		if (!entry.entryName.startsWith(rootPrefix))
			throw new ProjectExportError("unsupported-zip", mainT("projectArchive.invalidArchive"));
		const relative = entry.entryName.slice(rootPrefix.length);
		if (!isPortableProjectEntry(relative, entry.isDirectory, () => entry.getData()))
			throw new ProjectExportError("unsupported-zip", mainT("projectArchive.importUnavailable"));
		const dest = ensureSafeExtractionPath(projectDir, relative);
		if (payload.has(dest)) throw new ProjectExportError("unsupported-zip", mainT("projectArchive.invalidArchive"));
		payload.set(dest, entry);
	}

	await mkdir(config.workspacePath, { recursive: true });
	await mkdir(projectDir);
	try {
		for (const [dest, entry] of payload) {
			if (entry.isDirectory) {
				await mkdir(dest, { recursive: true });
				continue;
			}
			await mkdir(join(dest, ".."), { recursive: true });
			writeFileSync(dest, entry.getData(), { flag: "wx" });
		}
	} catch (error) {
		// Rollback: drop the half-extracted project dir so the user can retry cleanly.
		await rm(projectDir, { recursive: true, force: true }).catch((cleanup: unknown) => {
			log.warn("Failed to remove partial project import", cleanup instanceof Error ? cleanup.name : "unknown");
		});
		const message = error instanceof Error ? error.message : String(error);
		throw new ProjectExportError("extract-failed", mainT("projectArchive.extractFailed", { message }));
	}

	// Authorize the new root for fs IPC operations and register in config.
	allowProjectRoot(projectDir);
	await updateDesktopConfig((fresh) =>
		fresh.projects.some((p) => p.path === projectDir)
			? fresh
			: { ...fresh, projects: [...fresh.projects, { path: projectDir, name }] },
	);

	const missingSources = manifest.type === "batch" ? await collectMissingBatchSources(projectDir) : undefined;

	log.info(
		`imported ${manifest.type} project from ${zipPath} → ${projectDir} (missing-sources=${missingSources?.length ?? 0})`,
	);
	return {
		path: projectDir,
		name,
		type: manifest.type,
		missingSources: missingSources && missingSources.length > 0 ? missingSources : undefined,
	};
}

/** 读取项目 `.pi-square/meta.json`（用于识别 batch 等项目类型）；不存在或解析失败返回 null。 */
export async function readProjectMeta(projectDir: string): Promise<Record<string, unknown> | null> {
	const metaPath = join(projectDir, ".pi-square", "meta.json");
	if (typeof (await inspectArchivePath(metaPath, "file")) === "string") return null;
	try {
		return JSON.parse(readFileSync(metaPath, "utf-8")) as Record<string, unknown>;
	} catch {
		return null;
	}
}
