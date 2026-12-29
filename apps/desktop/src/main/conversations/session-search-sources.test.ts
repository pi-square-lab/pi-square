import type * as FsPromises from "node:fs/promises";
import { resolve } from "node:path";
import type { RuntimeHost } from "@pi-square/runtime-core";
import { describe, expect, it, vi } from "vitest";
import { listDesktopSessionSearchSources, narrowSessionSearchSources } from "./session-search-sources.js";

const probes = vi.hoisted(() => ({ readFile: vi.fn(), getProject: vi.fn() }));
vi.mock("../batch-tasks/batch-task-storage.js", () => ({ getProject: probes.getProject }));
vi.mock("../config/desktop-config-store.js", () => ({
	DEFAULT_CONVERSATION_CWD: "C:/conversation",
	DEFAULT_CONVERSATION_SESSION_DIR: "C:/conversation/sessions",
	DEFAULT_IM_CONVERSATION_CWD: "C:/im",
	DEFAULT_IM_CONVERSATION_SESSION_DIR: "C:/im/sessions",
	KB_PROCESSING_CWD: "C:/knowledge",
	KB_PROCESSING_SESSION_DIR: "C:/knowledge/sessions",
	readDesktopConfig: async () => ({
		projects: [
			{ path: "C:/project", name: "Project" },
			{ path: "C:/batch", name: "Batch" },
			{ path: "ssh://host/srv//App/" },
			{ path: "ssh://host/srv/App" },
			{ path: "ssh://host/srv/app" },
		],
		archivedProjects: [{ path: "C:/archive" }],
	}),
}));
vi.mock("node:fs/promises", async (importOriginal) => ({
	...(await importOriginal<typeof FsPromises>()),
	readFile: probes.readFile,
}));

it("展示来源不探测本机或 SSH 项目元数据，也不预读批量及知识记录", async () => {
	const list = vi.fn();
	const lease = new AbortController();
	const runtime = {
		batchRecords: { root: "C:/batch", signal: lease.signal, list },
		knowledgeRecords: { cwd: "C:/knowledge", root: "C:/knowledge/sessions", signal: lease.signal, list },
	} as unknown as RuntimeHost;
	const sources = await listDesktopSessionSearchSources(runtime);
	expect(probes.readFile.mock.calls).toEqual([]);
	expect(probes.getProject.mock.calls).toEqual([]);
	expect(list.mock.calls).toEqual([]);
	expect(sources.map(({ kind, cwd }) => [kind, cwd])).toEqual([
		["conversation", "C:/conversation"],
		["claw", "C:/im"],
		["project", "C:/project"],
		["batch", "C:/batch"],
		["project", "ssh://host/srv/App"],
		["project", "ssh://host/srv/app"],
		["project", "C:/knowledge"],
	]);
	expect(sources[0].sessionDir).toBe("C:/conversation/sessions");
	expect(sources[3]).toEqual({ cwd: "C:/batch", kind: "batch", name: "Batch" });
	lease.abort();
	const remaining = await listDesktopSessionSearchSources(runtime);
	expect(
		remaining.filter(({ kind, cwd }) => kind === "batch" || cwd === "C:/knowledge" || cwd === "C:/batch"),
	).toEqual([]);
});

describe("narrowSessionSearchSources", () => {
	const sources = [
		{ cwd: "C:/conversation", kind: "conversation" as const },
		{ cwd: "C:/im", kind: "claw" as const },
		{ cwd: "C:/project", kind: "project" as const, name: "Project" },
		{ cwd: "C:/other", kind: "project" as const, name: "Other" },
		{ cwd: "C:/batch", kind: "batch" as const, name: "Batch", sessions: [] },
	];

	it("保留活动工作区和批量分桶", () => {
		const narrowed = narrowSessionSearchSources(sources, ["C:/project", "C:/conversation/chat-1"]);
		expect(narrowed.map((source) => source.cwd)).toEqual(["C:/conversation", "C:/project", "C:/batch"]);
		expect(narrowSessionSearchSources(sources, ["C:/im"]).map((source) => source.cwd)).toEqual(["C:/im", "C:/batch"]);
	});

	it("未知工作区不收窄来源", () => {
		expect(narrowSessionSearchSources(sources, ["C:/project", undefined])).toHaveLength(sources.length);
	});

	it("SSH 项目主键不能和同名的本地路径混淆", () => {
		const cwd = "ssh://host/srv/App";
		const remote = { cwd, kind: "project" as const };
		const alias = { ...remote, cwd: resolve(cwd) };
		expect(narrowSessionSearchSources([remote, alias], [`${cwd}/`])).toEqual([remote]);
	});
});
