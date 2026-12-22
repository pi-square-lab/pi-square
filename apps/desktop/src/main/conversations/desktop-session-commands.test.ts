import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONVERSATION_CWD } from "../config/desktop-config-store.js";
import type { ConversationListChangedEvent } from "./conversation-list-events.js";
import { clearDefaultSessions, createDesktopSessionCommands } from "./desktop-session-commands.js";

const home = await vi.hoisted(async () => {
	const { mkdtemp } = await import("node:fs/promises");
	const { join } = await import("node:path");
	const home = await mkdtemp(join(import.meta.dirname, ".mixed-"));
	vi.stubEnv("TENGEN_HOME", home);
	return home;
});
afterAll(async () => {
	vi.unstubAllEnvs();
	await rm(home, { recursive: true, force: true });
});

function setup(cwd: string | undefined) {
	const calls: string[] = [];
	const events: ConversationListChangedEvent[] = [];
	const deleted: Array<(path: string) => boolean> = [];
	const commands = createDesktopSessionCommands({
		runtime: {
			deleteSession: vi.fn(async (path: string) => void calls.push(`delete ${path}`)),
			renameSession: vi.fn(async (path: string, name: string) => void calls.push(`rename ${path} ${name}`)),
		},
		onSessionsDeleted: (isDeleted) => deleted.push(isDeleted),
		forgetAnnotations: async (path) => void calls.push(`annotations ${path}`),
		assertOrdinary: async (path) => void calls.push(`assert ${path}`),
		readSessionCwd: async () => cwd,
		removeDirectory: vi.fn(async (dir: string) => void calls.push(`rm ${dir}`)),
		forgetUserMarks: (paths) => void calls.push(`forget ${paths.join(",")}`),
		emitListChanged: (event) => void events.push(event),
	});
	return { commands, calls, events, deleted };
}

describe("desktop session commands", () => {
	it("deletes a conversation with its workspace, marks and automations, then tells the list", async () => {
		const sub = join(DEFAULT_CONVERSATION_CWD, "0b6f4c2e-1d2a-4e0b-9c1a-2f3e4d5c6b7a");
		const { commands, calls, events, deleted } = setup(sub);
		await commands.delete("/s/a.jsonl");
		expect(calls).toEqual([
			"assert /s/a.jsonl",
			"delete /s/a.jsonl",
			"annotations /s/a.jsonl",
			"forget /s/a.jsonl",
			`rm ${sub}`,
		]);
		expect(deleted).toHaveLength(1);
		expect(deleted[0]("/s/a.jsonl")).toBe(true);
		expect(deleted[0]("/s/b.jsonl")).toBe(false);
		expect(events).toEqual([{ cwd: DEFAULT_CONVERSATION_CWD, sessionPath: "/s/a.jsonl" }]);
	});

	it.each([".tengen", "legacy-artifacts"])("会话头引用非工作区子目录 %s 时不递归删除", async (name) => {
		const { commands, calls } = setup(join(DEFAULT_CONVERSATION_CWD, name));
		await commands.delete("/s/old.jsonl");
		expect(calls.filter((call) => call.startsWith("rm "))).toEqual([]);
	});

	it("删除单个对话后保留工作区内另一个项目的会话", async () => {
		const sub = join(DEFAULT_CONVERSATION_CWD, "abbaabba-1d2a-4e0b-9c1a-2f3e4d5c6b7a");
		const nested = join(sub, "project", ".tengen", "sessions", "family.pi");
		await mkdir(nested, { recursive: true });
		await writeFile(join(nested, "session.sqlite"), "nested");
		const { commands, calls, deleted } = setup(sub);
		await commands.delete("/s/original.jsonl");
		expect(deleted[0]("/s/original.jsonl")).toBe(true);
		expect(calls.filter((call) => call.startsWith("rm "))).toEqual([]);
	});

	it("keeps a project's directory and lists the change under the project", async () => {
		const { commands, calls, events } = setup("/code/tengen");
		await commands.delete("/s/a.jsonl");
		expect(calls.some((call) => call.startsWith("rm "))).toBe(false);
		expect(events).toEqual([{ cwd: "/code/tengen", sessionPath: "/s/a.jsonl" }]);
	});

	it("逐条清空混合目录，拒删、Team、受管族、预留和无归属文件保留原内容", async ({ onTestFinished }) => {
		const dir = await mkdtemp(join(import.meta.dirname, ".mixed-"));
		onTestFinished(() => rm(dir, { recursive: true, force: true }));
		const kept = [
			"team.jsonl",
			"refused.jsonl",
			"unknown.jsonl",
			"other/a.jsonl",
			"family.pi/session.sqlite",
			"family.pi/writer.lock",
			".creating-key/reserved.json",
			".offline-key/snapshot",
			".session-admission-key",
		];
		for (const name of [...kept, "a.jsonl", "b.conversation.jsonl"]) {
			const path = join(dir, name);
			await mkdir(dirname(path), { recursive: true });
			await writeFile(path, name);
		}
		const first = join(DEFAULT_CONVERSATION_CWD, "11111111-1d2a-4e0b-9c1a-2f3e4d5c6b7a");
		const second = join(DEFAULT_CONVERSATION_CWD, "22222222-1d2a-4e0b-9c1a-2f3e4d5c6b7a");
		const calls: string[] = [];
		const refused: string[] = [];
		const deleted: string[] = [];
		const paths = [
			"a.jsonl",
			"team.jsonl",
			"refused.jsonl",
			"family.pi/session.sqlite",
			"other/a.jsonl",
			"b.conversation.jsonl",
		].map((name) => join(dir, name));
		const commands = createDesktopSessionCommands({
			runtime: {
				async deleteSession(path) {
					if (path === paths[2]) throw new Error("owner busy");
					await rm(path);
					calls.push(`delete ${path}`);
				},
				renameSession: vi.fn(async () => undefined),
			},
			onSessionsDeleted: (matches) => deleted.push(...paths.filter(matches)),
			forgetAnnotations: vi.fn(async () => undefined),
			assertOrdinary: async (path) => {
				if (path === paths[1]) throw new Error("Conversation is managed by Agent Team: t/s");
				return path;
			},
			readSessionCwd: async (path) => (path === paths[0] ? first : second),
			removeDirectory: vi.fn(async (dir: string) => void calls.push(`rm ${dir}`)),
			forgetUserMarks: vi.fn(),
			emitListChanged: vi.fn(),
		});

		const result = await clearDefaultSessions({
			dir,
			commands,
			onError: (path) => refused.push(path),
			runningPaths: () => [join(`${dir}-other`, "active.jsonl")],
			list: async () => paths.map((path) => ({ path, access: { delete: path !== paths[3] } })),
		});
		expect(result).toBe("incomplete");
		expect(refused).toEqual([paths[1], paths[2]]);
		expect(calls).toEqual([`delete ${paths[0]}`, `rm ${first}`, `delete ${paths[5]}`, `rm ${second}`]);
		expect(deleted).toEqual([paths[0], paths[5]]);
		for (const name of kept) expect(await readFile(join(dir, name), "utf8")).toBe(name);
	});

	it("运行路径按目录边界阻止清空，逐条删除之间重新检查，退出后可重试", async ({ onTestFinished }) => {
		const dir = await mkdtemp(join(import.meta.dirname, ".mixed-"));
		onTestFinished(() => rm(dir, { recursive: true, force: true }));
		for (const name of ["a.jsonl", "b.jsonl"]) await writeFile(join(dir, name), name);
		const running = [join(dir, "family.pi", "session.sqlite")];
		const clear = () =>
			clearDefaultSessions({
				dir,
				runningPaths: () => running,
				list: async () =>
					(await readdir(dir)).sort().map((name) => ({ path: join(dir, name), access: { delete: true } })),
				commands: {
					async delete(path) {
						await rm(path);
						if (path === join(dir, "a.jsonl")) running.push(join(dir, "b.jsonl"));
					},
				},
				onError: (_, error) => {
					throw error;
				},
			});
		expect(await clear()).toBe("running");
		expect((await readdir(dir)).sort()).toEqual(["a.jsonl", "b.jsonl"]);
		running.length = 0;
		expect(await clear()).toBe("running");
		expect(await readdir(dir)).toEqual(["b.jsonl"]);
		running.length = 0;
		expect(await clear()).toBeUndefined();
		expect(await readdir(dir)).toEqual([]);
	});

	it("renames only ordinary sessions and tells the list", async () => {
		const { commands, calls, events } = setup("/code/tengen");
		await commands.rename("/s/a.jsonl", "周报");
		expect(calls).toEqual(["assert /s/a.jsonl", "rename /s/a.jsonl 周报"]);
		expect(events).toEqual([{ cwd: "/code/tengen", sessionPath: "/s/a.jsonl" }]);
	});

	it("stops before touching anything when the session belongs to a team", async () => {
		const deleteSession = vi.fn(async () => undefined);
		const commands = createDesktopSessionCommands({
			runtime: { deleteSession, renameSession: vi.fn(async () => undefined) },
			onSessionsDeleted: vi.fn(),
			forgetAnnotations: vi.fn(),
			assertOrdinary: async () => {
				throw new Error("Conversation is managed by Agent Team: t/s");
			},
			readSessionCwd: async () => "/code",
			forgetUserMarks: vi.fn(),
			emitListChanged: vi.fn(),
		});
		await expect(commands.delete("/s/a.jsonl")).rejects.toThrow("Agent Team");
		expect(deleteSession).not.toHaveBeenCalled();
	});
});
