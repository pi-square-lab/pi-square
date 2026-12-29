import { EventEmitter, once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import * as atomic from "@pi-square/toolkit/atomic-write";
import { expect, it, onTestFinished, vi } from "vitest";
import { getTaskState, saveTaskState } from "./batch-task-state.js";

vi.mock("../logger.js", () => ({ getAppLogger: () => ({ debug() {}, error() {} }) }));
vi.mock("./batch-task-storage", () => ({ discoverBatchProjects: async () => [] }));

it("普通 JSONL 保持防抖；阻塞的原子写完成后才可提交受管暂停，旧定时器不重复覆盖", async () => {
	const project = await mkdtemp(join(import.meta.dirname, ".batch-state-"));
	vi.stubEnv("PI_SQUARE_HOME", join(project, "home"));
	const file = join(project, ".pi-square", "task-states.json");
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const gate = new EventEmitter();
	onTestFinished(async () => {
		gate.emit("release");
		vi.useRealTimers();
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
		await rm(project, { recursive: true, force: true });
	});
	const legacy = { taskId: "legacy", sessionPath: join(project, "legacy.jsonl"), lastModified: 1 };
	await saveTaskState(project, legacy.taskId, { ...legacy, status: "running" });
	await saveTaskState(project, legacy.taskId, { ...legacy, status: "completed" });
	expect(existsSync(file)).toBe(false);
	const writer = atomic.atomicWriteJSONAsync;
	const reached = once(gate, "writing");
	vi.spyOn(atomic, "atomicWriteJSONAsync").mockImplementationOnce(async (path, snapshot) => {
		gate.emit("writing");
		await once(gate, "release");
		await writer(path, snapshot);
	});
	const managed = { taskId: "family", sessionPath: join(project, "family.pi", "session.sqlite"), lastModified: 1 };
	const first = saveTaskState(project, managed.taskId, { ...managed, status: "running" });
	await reached;
	const second = saveTaskState(project, managed.taskId, { ...managed, status: "paused" });
	expect(await getTaskState(project, managed.taskId)).toMatchObject({ status: "paused" });
	gate.emit("release");
	await Promise.all([first, second]);
	expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({
		legacy: { status: "completed" },
		family: { status: "paused", sessionPath: managed.sessionPath },
	});
	await rm(file);
	await vi.advanceTimersByTimeAsync(100);
	expect(existsSync(file)).toBe(false);
});
