import { link, lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONVERSATION_CWD } from "../config/desktop-config-store.js";
import type { ConversationListChangedEvent } from "./conversation-list-events.js";
import { clearDefaultSessions, createDesktopSessionCommands } from "./desktop-session-commands.js";

const home = await vi.hoisted(async () => {
	const { mkdtemp } = await import("node:fs/promises");
	const { join } = await import("node:path");
	const home = await mkdtemp(join(import.meta.dirname, ".commands-"));
	vi.stubEnv("PI_SQUARE_HOME", home);
	return home;
});

vi.mock(import("node:fs/promises"), { spy: true });

beforeEach(() => vi.clearAllMocks());
afterAll(async () => {
	vi.unstubAllEnvs();
	await rm(home, { recursive: true, force: true });
});

async function family(dir: string, key: string) {
	const path = join(dir, `${key.repeat(64)}.pi`, "session.sqlite");
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, key);
	return path;
}

async function setup(cwd = join(home, "project")) {
	const dir = await mkdtemp(join(home, "sessions-"));
	const path = await family(dir, "a");
	const resolveManagedSession = vi.fn(async (target: string) => ({ path: target, familyPath: target, cwd }));
	const events: ConversationListChangedEvent[] = [];
	const annotations = new Set([path]);
	const marks = new Set([path]);
	const automations = new Set([path, `${path}-other`]);
	const runtime = {
		resolveSessionAccess: vi.fn(async () => ({ delete: true, rename: true })),
		deleteSession: vi.fn(async (target: string) => rm(target)),
		renameSession: (target: string, name: string) => writeFile(target, name),
	};
	const deps = {
		runtime,
		resolveManagedSession,
		onSessionsDeleted(matches: (target: string) => boolean) {
			for (const target of automations) if (matches(target)) automations.delete(target);
		},
		forgetAnnotations: async (target: string) => void annotations.delete(target),
		assertOrdinary: vi.fn(async (_target: string) => undefined),
		forgetUserMarks(targets: readonly string[]) {
			for (const target of targets) marks.delete(target);
		},
		emitListChanged: (event: ConversationListChangedEvent) => void events.push(event),
	};
	const commands = createDesktopSessionCommands(deps);
	const list = vi.fn(async () => [{ path, access: { delete: true } }]);
	const running: string[] = [];
	const onError = vi.fn();
	const clear = () => clearDefaultSessions({ dir, commands, list, runningPaths: () => running, onError });
	return { ...deps, commands, dir, path, cwd, clear, list, running, onError, annotations, marks, automations, events };
}

describe("desktop session commands", () => {
	it("重命名后删除受管会话，并回收专属工作区、标记和自动化绑定", async () => {
		const cwd = join(DEFAULT_CONVERSATION_CWD, "0b6f4c2e-1d2a-4e0b-9c1a-2f3e4d5c6b7a");
		await mkdir(cwd, { recursive: true });
		await writeFile(join(cwd, "report.md"), "report");
		const state = await setup(cwd);
		const { path, commands } = state;
		await commands.rename(path, "周报");
		expect(await readFile(path, "utf8")).toBe("周报");
		await commands.delete(path);
		await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
		await expect(lstat(cwd)).rejects.toMatchObject({ code: "ENOENT" });
		expect([...state.annotations]).toEqual([]);
		expect([...state.marks]).toEqual([]);
		expect([...state.automations]).toEqual([`${path}-other`]);
		const event = { cwd: DEFAULT_CONVERSATION_CWD, sessionPath: path };
		expect(state.events).toEqual([event, event]);
	});

	it("保留项目和带嵌套存储的会话工作区", async () => {
		for (const cwd of [
			join(home, "project"),
			join(DEFAULT_CONVERSATION_CWD, "abbaabba-1d2a-4e0b-9c1a-2f3e4d5c6b7a"),
		]) {
			const nested = await family(join(cwd, "project", ".pi-square", "sessions"), "b");
			const { commands, path } = await setup(cwd);
			await commands.delete(path);
			expect(await readFile(nested, "utf8")).toBe("b");
		}
	});

	it("工作区被替换为链接时仍清理会话标记，但不回收链接和其目标", async () => {
		const cwd = join(DEFAULT_CONVERSATION_CWD, "defacade-1d2a-4e0b-9c1a-2f3e4d5c6b7a");
		const state = await setup(cwd);
		await mkdir(dirname(cwd), { recursive: true });
		await symlink(state.dir, cwd, "junction");
		const report = join(state.dir, "output.md");
		await writeFile(report, "kept");
		await state.commands.delete(state.path);
		expect([...state.marks]).toEqual([]);
		expect((await lstat(cwd)).isSymbolicLink()).toBe(true);
		expect(await readFile(report, "utf8")).toBe("kept");
		expect(vi.mocked(readdir).mock.calls.map(([target]) => target)).not.toContain(cwd);
	});

	it("清空仅按目录授权逐条删除，不扫描混合目录、不打开或删除旧文件", async () => {
		const state = await setup();
		const { dir, path, list, runtime } = state;
		const legacy = join(dir, "old.conversation.jsonl");
		await writeFile(legacy, "untouched");
		const team = await family(dir, "b");
		const refused = await family(dir, "c");
		const denied = await family(dir, "d");
		const other = await family(join(dir, "nested"), "e");
		const second = await family(dir, "f");
		for (const target of [refused, team, denied, other, second]) state.marks.add(target);
		state.running.push(join(`${dir}-other`, "active"));
		list.mockResolvedValue(
			[path, team, refused, denied, legacy, other, path, second].map((target) => ({
				path: target,
				access: { delete: target !== denied },
			})),
		);
		state.assertOrdinary.mockImplementation(async (target) => {
			if (target === team) throw new Error("Conversation is managed by Agent Team: t/s");
		});
		runtime.deleteSession.mockImplementation(async (target) => {
			if (target === refused) throw new Error("owner busy");
			await rm(target);
		});
		expect(await state.clear()).toBe("incomplete");
		expect(state.onError.mock.calls.map(([target]) => target)).toEqual([team, refused]);
		expect([...state.marks]).toEqual([refused, team, denied, other]);
		expect(state.events).toEqual([
			{ sessionPath: path, cwd: state.cwd },
			{ sessionPath: second, cwd: state.cwd },
		]);
		expect(vi.mocked(readdir).mock.calls.map(([target]) => target)).toEqual([]);
		for (const method of [lstat, open, readFile, state.resolveManagedSession]) {
			expect(vi.mocked(method).mock.calls.map(([target]) => target)).not.toContain(legacy);
		}
		expect(await readFile(legacy, "utf8")).toBe("untouched");
		for (const kept of [team, refused, denied, other]) expect((await lstat(kept)).isFile()).toBe(true);
	});

	it("清空前和逐条删除之间重验运行状态，退出后可重试", async () => {
		const { dir, path, runtime, running, clear, list } = await setup();
		const second = await family(dir, "b");
		running.push(path);
		expect(await clear()).toBe("running");
		expect(await readFile(path, "utf8")).toBe("a");
		running.length = 0;
		list.mockResolvedValueOnce([path, second].map((target) => ({ path: target, access: { delete: true } })));
		runtime.deleteSession.mockImplementationOnce(async (target) => {
			await rm(target);
			running.push(second);
		});
		expect(await clear()).toBe("running");
		expect(await readFile(second, "utf8")).toBe("b");
		running.length = 0;
		list.mockResolvedValue([{ path: second, access: { delete: true } }]);
		expect(await clear()).toBeUndefined();
		await expect(lstat(second)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("目录行不匹配、权限撤回和 Team 接管均阻止写入及附属清理", async () => {
		const state = await setup();
		const { commands, runtime, path, resolveManagedSession } = state;
		resolveManagedSession.mockResolvedValueOnce({ path: `${path}-other`, familyPath: path, cwd: state.cwd });
		await expect(commands.delete(path)).rejects.toThrow();
		runtime.resolveSessionAccess.mockResolvedValue({ delete: false, rename: false });
		expect(await state.clear()).toBe("incomplete");
		await expect(commands.rename(path, "blocked")).rejects.toThrow();
		runtime.resolveSessionAccess.mockResolvedValue({ delete: true, rename: true });
		state.assertOrdinary.mockRejectedValue(new Error("Agent Team"));
		await expect(commands.rename(path, "blocked")).rejects.toThrow("Agent Team");
		await expect(commands.delete(path)).rejects.toThrow("Agent Team");
		expect(await readFile(path, "utf8")).toBe("a");
		expect([...state.annotations]).toEqual([path]);
		expect([...state.marks]).toEqual([path]);
		expect([...state.automations]).toEqual([path, `${path}-other`]);
		expect(state.events).toEqual([]);
	});

	it("拒绝旧路径、硬链接和祖先链接，不触发受管查询或清空列表", async () => {
		const { commands, path, dir, list, resolveManagedSession } = await setup();
		const alias = join(home, "alias");
		await symlink(dir, alias, "junction");
		const linked = join(alias, `${"a".repeat(64)}.pi`, "session.sqlite");
		await link(path, join(dir, "hard-link"));
		for (const target of [join(dir, "old.jsonl"), linked, path]) {
			await expect(commands.delete(target)).rejects.toThrow();
			await expect(commands.rename(target, "blocked")).rejects.toThrow();
		}
		expect(resolveManagedSession.mock.calls.map(([target]) => target)).toEqual([]);
		expect(await clearDefaultSessions({ dir: alias, commands, list, runningPaths: () => [], onError: vi.fn() })).toBe(
			"incomplete",
		);
		expect(list).not.toHaveBeenCalled();
		expect(vi.mocked(lstat).mock.calls.map(([target]) => target)).not.toContain(dirname(linked));
	});

	it("清空拒绝在获取目录列表后替换的同名目录", async () => {
		const { dir, path, clear, list, marks } = await setup();
		list.mockImplementationOnce(async () => {
			await rename(dir, `${dir}-old`);
			await family(dir, "a");
			await writeFile(path, "replacement");
			return [{ path, access: { delete: true } }];
		});
		expect(await clear()).toBe("incomplete");
		expect(await readFile(path, "utf8")).toBe("replacement");
		expect([...marks]).toEqual([path]);
	});

	it("删除前重验，权限查询期间被换成链接的目录不可写", async () => {
		const { dir, path, runtime, clear, marks } = await setup();
		const elsewhere = await family(join(dir, "elsewhere"), "b");
		runtime.resolveSessionAccess.mockImplementationOnce(async () => {
			await rm(dirname(path), { recursive: true });
			await symlink(dirname(elsewhere), dirname(path), "junction");
			return { delete: true, rename: true };
		});
		expect(await clear()).toBe("incomplete");
		expect([...marks]).toEqual([path]);
		expect(await readFile(elsewhere, "utf8")).toBe("b");
	});
});
