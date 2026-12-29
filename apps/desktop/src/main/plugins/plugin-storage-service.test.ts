import fs, { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const mockState = vi.hoisted(() => ({ home: "" }));
vi.mock("@pi-square/action-rpc", () => ({ getPiSquareHomePath: () => mockState.home }));

import {
	commitPluginStorage,
	deletePluginBlob,
	getPluginBlobFile,
	getPluginBlobRef,
	listPluginFiles,
	pluginBlobPreviewMime,
	putPluginBlob,
	putPluginBlobFromFile,
	readPluginBlob,
	readPluginFile,
	readPluginStorageSnapshot,
	writePluginFile,
} from "./plugin-storage-service.js";

describe("plugin storage commits", () => {
	beforeAll(async () => {
		mockState.home = await mkdtemp(join(tmpdir(), "pi-square-plugin-storage-"));
	});

	afterAll(async () => {
		await rm(mockState.home, { recursive: true, force: true });
	});

	it("publishes multiple logical files through one revision", async () => {
		const committed = await commitPluginStorage("atomic-plugin", [
			{ type: "write", path: "city.json", data: '{"cities":[]}', encoding: "utf8" },
			{ type: "write", path: "project.json", data: "", encoding: "utf8" },
			{ type: "write", path: "manifest.json", data: '{"schemaVersion":1}', encoding: "utf8" },
		]);

		const snapshot = await readPluginStorageSnapshot(
			"atomic-plugin",
			["city.json", "project.json", "manifest.json"],
			"utf8",
		);

		expect(snapshot).toEqual({
			revision: committed.revision,
			files: {
				"city.json": '{"cities":[]}',
				"project.json": "",
				"manifest.json": '{"schemaVersion":1}',
			},
		});
		expect(await listPluginFiles("atomic-plugin")).toEqual(["city.json", "manifest.json", "project.json"]);
	});

	it("uses expectedRevision for optimistic concurrency and supports removal", async () => {
		const initial = await commitPluginStorage("conflict-plugin", [
			{ type: "write", path: "settings.json", data: "{}", encoding: "utf8" },
		]);
		const next = await commitPluginStorage(
			"conflict-plugin",
			[{ type: "remove", path: "settings.json" }],
			initial.revision,
		);

		await expect(
			commitPluginStorage(
				"conflict-plugin",
				[{ type: "write", path: "settings.json", data: "stale", encoding: "utf8" }],
				initial.revision,
			),
		).rejects.toThrow("revision conflict");
		expect(await readPluginFile("conflict-plugin", "settings.json", "utf8")).toBeNull();
		expect(next.revision).not.toBe(initial.revision);
	});

	it("ignores an unreferenced revision until HEAD is atomically switched", async () => {
		const committed = await commitPluginStorage("crash-plugin", [
			{ type: "write", path: "city.json", data: "old", encoding: "utf8" },
		]);
		const metadataRoot = join(mockState.home, "plugin-data", "crash-plugin", ".storage");
		await mkdir(join(metadataRoot, "objects"), { recursive: true });
		await mkdir(join(metadataRoot, "revisions"), { recursive: true });
		await writeFile(join(metadataRoot, "objects", "orphan.bin"), "new");
		await writeFile(
			join(metadataRoot, "revisions", "orphan.json"),
			JSON.stringify({
				schemaVersion: 1,
				revision: "orphan",
				files: { "city.json": { objectId: "orphan", sizeBytes: 3, modifiedAt: 0 } },
			}),
		);

		expect(await readFile(join(metadataRoot, "HEAD"), "utf8")).toBe(committed.revision);
		expect(await readPluginFile("crash-plugin", "city.json", "utf8")).toBe("old");
	});

	it("不探测、复制或读取旧图片目录，当前命名空间从空白开始", async () => {
		const id = "isolated-plugin";
		const old = join(mockState.home, "plugin-images", id);
		await mkdir(old, { recursive: true });
		await writeFile(join(old, "settings.json"), "old");
		const probes = [
			vi.spyOn(fs, "access"),
			vi.spyOn(fs, "cp"),
			vi.spyOn(fs, "readFile"),
			vi.spyOn(fs, "readdir"),
			vi.spyOn(fs, "lstat"),
		];
		syncBuiltinESMExports();
		try {
			expect(await readPluginBlob(id, "old")).toBeNull();
			expect(await getPluginBlobRef(id, "old")).toBeNull();
			await deletePluginBlob(id, "old");
			expect.soft(await listPluginFiles(id)).toEqual([]);
			await writePluginFile(id, "settings.json", "new", "utf8");
			expect(await readPluginFile(id, "settings.json", "utf8")).toBe("new");
			const touched = probes
				.flatMap((probe) => probe.mock.calls.map(([path]) => String(path)))
				.filter((path) => path.includes("plugin-images"));
			expect(touched).toEqual([]);
		} finally {
			for (const probe of probes) probe.mockRestore();
			syncBuiltinESMExports();
		}
		expect(await readFile(join(old, "settings.json"), "utf8")).toBe("old");
		await expect(fs.access(join(mockState.home, "plugin-data", id, "settings.json"))).rejects.toMatchObject({
			code: "ENOENT",
		});
	});

	it("只按已提交的清单读取逻辑文件，不枚举或收编同名散文件", async () => {
		const id = "direct-plugin";
		const root = join(mockState.home, "plugin-data", id);
		await mkdir(join(root, "blobs"), { recursive: true });
		await writeFile(join(root, "settings"), "old");
		await writeFile(join(root, "blobs", "image.blob"), "bytes");
		const scan = vi.spyOn(fs, "readdir");
		syncBuiltinESMExports();
		try {
			expect.soft(await readPluginFile(id, "settings", "utf8")).toBeNull();
			expect.soft(await listPluginFiles(id)).toEqual([]);
			expect(scan.mock.calls.map(([path]) => path)).not.toContain(root);
		} finally {
			scan.mockRestore();
			syncBuiltinESMExports();
		}
		await writePluginFile(id, "settings", "current", "utf8");
		expect(await readPluginFile(id, "settings", "utf8")).toBe("current");
		expect(await readFile(join(root, "settings"), "utf8")).toBe("old");
	});

	it("当前 Blob 可从内存或文件写入、覆盖、预览和删除，不进入逻辑文件清单", async () => {
		const id = "blob-plugin";
		const blob = { id: "photo.v1", mimeType: "image/png", data: Buffer.from("first").toString("base64") };
		const ref = await putPluginBlob(id, blob);
		expect(await getPluginBlobRef(id, blob.id)).toEqual(ref);
		expect(await readPluginBlob(id, blob.id)).toEqual({ data: blob.data, mimeType: blob.mimeType });
		expect(await pluginBlobPreviewMime(id, "photo.v1.blob")).toBe("image/png");
		const source = join(mockState.home, "input.bin");
		await writeFile(source, "second");
		await putPluginBlobFromFile(id, { id: blob.id, path: source, mimeType: blob.mimeType });
		expect(await getPluginBlobFile(id, blob.id)).toMatchObject({ sizeBytes: 6, mimeType: blob.mimeType });
		expect((await readPluginBlob(id, blob.id))?.data).toBe(Buffer.from("second").toString("base64"));
		expect(await listPluginFiles(id)).toEqual([]);
		await deletePluginBlob(id, blob.id);
		expect(await getPluginBlobFile(id, blob.id)).toBeNull();
		expect(await readPluginBlob(id, blob.id)).toBeNull();
	});

	it.each([{ extension: "png" }, { path: "blobs/old.png" }, { path: "settings" }])(
		"不沿用、覆盖或删除非当前格式的 Blob：%j",
		async (fields) => {
			const id = "old-blob";
			const root = join(mockState.home, "plugin-data", id);
			await mkdir(join(root, "blobs"), { recursive: true });
			await mkdir(join(root, "blob-metadata"), { recursive: true });
			const metadata = join(root, "blob-metadata", "old.json");
			const raw = JSON.stringify({ ...fields, mimeType: "image/png" });
			await writeFile(metadata, raw);
			await writeFile(join(root, "blobs", "old.png"), "old");
			await writeFile(join(root, "settings"), "private");
			await expect(readPluginBlob(id, "old")).rejects.toThrow(/blob/i);
			await expect(getPluginBlobFile(id, "old")).rejects.toThrow(/blob/i);
			await expect(getPluginBlobRef(id, "old")).rejects.toThrow(/blob/i);
			await expect(pluginBlobPreviewMime(id, "old.png")).rejects.toThrow(/blob/i);
			await expect(deletePluginBlob(id, "old")).rejects.toThrow(/blob/i);
			await expect(putPluginBlob(id, { id: "old", data: "", mimeType: "image/png" })).rejects.toThrow(/blob/i);
			expect(await readFile(metadata, "utf8")).toBe(raw);
			expect(await readFile(join(root, "blobs", "old.png"), "utf8")).toBe("old");
			expect(await readFile(join(root, "settings"), "utf8")).toBe("private");
		},
	);

	it("拒绝把当前命名空间联接到旧目录，读写均不初始化旧目录", async () => {
		const id = "redirected-plugin";
		const old = join(mockState.home, "plugin-images", id);
		await mkdir(old, { recursive: true });
		await mkdir(join(mockState.home, "plugin-data"), { recursive: true });
		await symlink(old, join(mockState.home, "plugin-data", id), "junction");
		await expect(listPluginFiles(id)).rejects.toThrow(/directory/i);
		await expect(putPluginBlob(id, { id: "a", data: "", mimeType: "image/png" })).rejects.toThrow(/directory/i);
		expect(await fs.readdir(old)).toEqual([]);
	});

	it("已发布清单丢失 HEAD 或版本不匹配时拒绝重建，原内容仍可恢复", async () => {
		const id = "damaged-revision";
		const value = Buffer.from([0, 255, 42]).toString("base64");
		const { revision } = await writePluginFile(id, "assets/data.bin", value, "base64");
		const root = join(mockState.home, "plugin-data", id, ".storage");
		const head = join(root, "HEAD");
		const manifest = join(root, "revisions", `${revision}.json`);
		const raw = await readFile(manifest, "utf8");
		await rm(head);
		await expect(writePluginFile(id, "assets/data.bin", "lost", "utf8")).rejects.toThrow(/HEAD/);
		await expect(fs.access(head)).rejects.toMatchObject({ code: "ENOENT" });
		expect(await readFile(manifest, "utf8")).toBe(raw);
		await writeFile(head, revision);
		await writeFile(manifest, JSON.stringify({ schemaVersion: 0, revision, files: {} }));
		await expect(listPluginFiles(id)).rejects.toThrow(/manifest/);
		await writeFile(manifest, raw);
		expect(await readPluginFile(id, "assets/data.bin", "base64")).toBe(value);
	});

	it("无主数据或硬链接 Blob 不能覆盖、读取或删除旧文件", async () => {
		const id = "orphan-blob";
		const root = join(mockState.home, "plugin-data", id, "blobs");
		await mkdir(root, { recursive: true });
		const orphan = join(root, "orphan.blob");
		await writeFile(orphan, "old");
		const input = { id: "orphan", data: "", mimeType: "image/png" };
		expect(await readPluginBlob(id, input.id)).toBeNull();
		await deletePluginBlob(id, input.id);
		await expect(putPluginBlob(id, input)).rejects.toThrow(/metadata/);
		await fs.link(orphan, join(root, "alias.blob"));
		await expect(readPluginBlob(id, "alias")).rejects.toThrow(/storage file/);
		await expect(deletePluginBlob(id, "alias")).rejects.toThrow(/storage file/);
		expect(await readFile(orphan, "utf8")).toBe("old");
	});

	it("rejects logical access to host metadata", async () => {
		await expect(
			commitPluginStorage("reserved-plugin", [
				{ type: "write", path: ".storage/HEAD", data: "forged", encoding: "utf8" },
			]),
		).rejects.toThrow("reserved");
		await expect(readPluginStorageSnapshot("reserved-plugin", [".storage/HEAD"], "utf8")).rejects.toThrow("reserved");
		await expect(
			commitPluginStorage("reserved-plugin", [
				{ type: "write", path: "C:/outside.json", data: "forged", encoding: "utf8" },
			]),
		).rejects.toThrow("Invalid plugin storage path");
	});

	it("rejects empty transactions instead of publishing no-op revisions", async () => {
		await expect(commitPluginStorage("empty-plugin", [])).rejects.toThrow("between 1 and 128");
	});
});
