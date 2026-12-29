import fs, { link, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentTeamFixture } from "@pi-square/agent-team";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentTeamFileRepository } from "./agent-team-file-repository.js";
import { createAgentTeamStorageKey } from "./agent-team-storage-layout.js";

vi.mock("../logger.js", () => ({
	getAppLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const temporaryDirectories: string[] = [];

async function fixture() {
	const home = await mkdtemp(join(tmpdir(), "pi-square-team-"));
	temporaryDirectories.push(home);
	const root = join(home, "agent-teams");
	await mkdir(root);
	return { root, home, repository: createAgentTeamFileRepository({ root }) };
}

afterEach(async () => {
	vi.restoreAllMocks();
	syncBuiltinESMExports();
	for (const directory of temporaryDirectories.splice(0)) await rm(directory, { recursive: true, force: true });
});

describe("Agent Team storage layout", () => {
	it("creates readable, stable and path-safe directory keys", () => {
		expect(createAgentTeamStorageKey("深度 研究 / Review", "team-a")).toMatch(/^深度-研究-review--[a-f0-9]{10}$/u);
		expect(createAgentTeamStorageKey("CON", "..")).toMatch(/^con--[a-f0-9]{10}$/u);
		expect(createAgentTeamStorageKey("Same name", "team-a")).not.toBe(
			createAgentTeamStorageKey("Same name", "team-b"),
		);
	});

	it("initializes an empty directory without searching or rewriting sibling sessions", async () => {
		const { home, root, repository } = await fixture();
		const sessions = join(home, "desktop-app", "agent-teams", "sessions");
		await mkdir(sessions, { recursive: true });
		const path = join(sessions, "history.jsonl");
		const content = '{"teamId":"builtin:team:dev"}\n';
		await writeFile(path, content);
		const reads = vi.spyOn(fs, "readFile");
		const opens = vi.spyOn(fs, "open");
		syncBuiltinESMExports();
		const first = await repository.read();
		expect(await createAgentTeamFileRepository({ root }).read()).toEqual(first);
		expect([...reads.mock.calls, ...opens.mock.calls].some(([file]) => file === path)).toBe(false);
		expect(await readFile(path, "utf8")).toBe(content);
		expect(await readdir(root)).toEqual(["index.json"]);
	});

	it.each(["missing", "v1", "unmarked", "journal"])("rejects %s storage without reading definitions", async (kind) => {
		const { root, repository } = await fixture();
		const index = { schemaVersion: 1, revision: 1, layoutVersion: 2, teams: {}, agents: {} };
		const file = join(root, "index.json");
		if (kind === "v1") await writeFile(file, JSON.stringify({ schemaVersion: 1, revision: 1 }));
		if (kind === "unmarked") await writeFile(file, JSON.stringify(index));
		if (kind === "journal") {
			await writeFile(
				join(root, ".storage-migration-v2.json"),
				JSON.stringify({
					layoutVersion: 2,
					index,
					moves: [],
					pathMappings: [],
					idMappings: {},
				}),
			);
		}
		const directory = join(root, "agents", "old");
		await mkdir(directory, { recursive: true });
		const metadata = join(directory, "agent.json");
		const content = JSON.stringify({ id: "builtin:agent:master", name: "Sample" });
		await writeFile(metadata, content);
		const before = await readdir(root);
		const reads = vi.spyOn(fs, "readFile");
		const opens = vi.spyOn(fs, "open");
		syncBuiltinESMExports();
		await expect(repository.read()).rejects.toThrow(/Agent Team storage/);
		await expect(repository.write(createAgentTeamFixture())).rejects.toThrow(/Agent Team storage/);
		expect(
			[...reads.mock.calls, ...opens.mock.calls].filter(([path]) => String(path).startsWith(root) && path !== file),
		).toEqual([]);
		expect(await readdir(root)).toEqual(before);
		expect(await readFile(metadata, "utf8")).toBe(content);
	});

	it("rejects an old root name before creating anything", async () => {
		const { home } = await fixture();
		const repository = createAgentTeamFileRepository({ root: join(home, ".tengen2", "agent-teams") });
		await expect(repository.read()).rejects.toThrow();
		expect(await readdir(home)).toEqual(["agent-teams"]);
	});

	it("rechecks index ownership on write and never claims a foreign directory", async () => {
		const { root, repository } = await fixture();
		await repository.read();
		const file = join(root, "index.json");
		const index = JSON.parse(await readFile(file, "utf8"));
		const old = join(root, "agents", "other");
		await mkdir(old, { recursive: true });
		await writeFile(join(old, "keep"), "unchanged");
		for (const agents of [
			{ profile: "other" },
			{ "builtin:agent:master": createAgentTeamStorageKey("master", "builtin:agent:master") },
		]) {
			const content = JSON.stringify({ ...index, agents });
			await writeFile(file, content);
			await expect(repository.write(createAgentTeamFixture())).rejects.toThrow();
			expect(await readFile(file, "utf8")).toBe(content);
			expect(await readdir(join(root, "agents"))).toEqual(["other"]);
			expect(await readFile(join(old, "keep"), "utf8")).toBe("unchanged");
		}
	});

	it("does not overwrite an unindexed directory with the same generated key", async () => {
		const { root, repository } = await fixture();
		await repository.read();
		const document = createAgentTeamFixture();
		const agent = document.agents[0]!;
		const target = join(root, "agents", createAgentTeamStorageKey(agent.name, agent.id));
		await mkdir(target, { recursive: true });
		await writeFile(join(target, "agent.json"), "unchanged");
		await expect(repository.write(document)).rejects.toThrow("Unowned Agent Team storage directory");
		expect(await readFile(join(target, "agent.json"), "utf8")).toBe("unchanged");
		expect(await repository.read()).toMatchObject({ agents: [], teams: [] });
	});

	it("does not follow linked indexes or definition directories", async () => {
		const { root, home, repository } = await fixture();
		await repository.read();
		const alias = join(home, "copy.json");
		await link(join(root, "index.json"), alias);
		await expect(repository.read()).rejects.toThrow();
		await rm(alias);
		const target = join(home, ".tengen");
		await mkdir(target);
		await symlink(target, join(root, "agents"), "junction");
		await expect(repository.write(createAgentTeamFixture())).rejects.toThrow();
		expect(await readdir(target)).toEqual([]);
	});
});
