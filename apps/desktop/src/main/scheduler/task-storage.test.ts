import type * as Fs from "node:fs/promises";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { TaskExecutionRecord } from "../../shared/automation.js";

const disk = vi.hoisted(() => ({ home: "", refusal: undefined as string | undefined }));
vi.mock("@pi-square/action-rpc", () => ({ getPiSquareHomePath: () => disk.home }));
vi.mock("node:fs/promises", async (load) => {
	const fs = await load<typeof Fs>();
	return {
		...fs,
		async rename(from: string, to: string) {
			if (disk.refusal && to.endsWith(".jsonl")) {
				const code = disk.refusal;
				disk.refusal = undefined;
				throw Object.assign(new Error(`${code}: rename`), { code });
			}
			await fs.rename(from, to);
		},
	};
});

beforeAll(async () => {
	disk.home = await mkdtemp(join(import.meta.dirname, ".records-"));
});
afterAll(async () => {
	if (disk.home) await rm(disk.home, { recursive: true, force: true });
});

it.each(["EPERM", "ENOSPC"])("替换运行记录时遇到 %s，读取者只能看到已发布的完整状态", async (code) => {
	const { writeRecord, loadRecords } = await import("./task-storage.js");
	const running: TaskExecutionRecord = {
		id: "run",
		taskId: code,
		startedAt: 1,
		completedAt: null,
		status: "running",
		prompt: "report",
		responsePreview: "",
	};
	await writeRecord(running);
	expect(await loadRecords(code)).toEqual([running]);
	const aborted = { ...running, status: "aborted" as const, completedAt: 2 };
	disk.refusal = code;
	if (code === "EPERM") await writeRecord(aborted);
	else await expect(writeRecord(aborted)).rejects.toMatchObject({ code });
	expect(disk.refusal).toBeUndefined();
	expect(await loadRecords(code)).toEqual([code === "EPERM" ? aborted : running]);
	expect(await readdir(join(disk.home, "task-records", code))).toEqual(["run.jsonl"]);
});
