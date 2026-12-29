import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { clearDefaultArtifacts } from "./default-artifacts.js";

const uuid = "0c558d85-6603-4e52-81a4-ba686d57a3e4";
async function fixture() {
	const base = await mkdtemp(join(import.meta.dirname, ".artifacts-"));
	onTestFinished(() => rm(base, { recursive: true, force: true }));
	const root = join(base, "conversation");
	async function put(name: string) {
		const path = join(root, name);
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, name);
		return path;
	}
	return { base, root, put };
}

it("清空旧产物和普通业务数据库，保留 UUID 目录壳、各级会话和收据", async () => {
	const { root, put } = await fixture();
	const kept = [
		".pi-square/sessions/old.jsonl",
		`${uuid}/.pi-square/sessions/nested.jsonl`,
		"sub/deep/.PI_SQUARE/sessions/family.pi/session.sqlite",
		"sub/.pi-square/sessions/.session-admission-key",
		"sub/.pi-square/sessions/physical-operations/receipts.sqlite",
	];
	for (const name of kept) await put(name);
	for (const name of ["report.md", `${uuid}/output.txt`, "sub/deep/output.txt", "empty/business.sqlite"])
		await put(name);
	await clearDefaultArtifacts(root, "conversation", () => [join(`${root}-other`, "session.jsonl")]);
	expect(await readdir(root).then((names) => names.sort())).toEqual([".pi-square", uuid, "sub"]);
	expect(await readdir(join(root, uuid))).toEqual([".pi-square"]);
	expect(existsSync(join(root, "sub/deep/output.txt"))).toBe(false);
	for (const name of kept) expect(await readFile(join(root, name), "utf8")).toBe(name);
});

it("清理跳过嵌套旧产品目录、历史旁挂和调试根，仍删除相邻产物", async () => {
	const { root, put } = await fixture();
	const kept = [
		"sub/.tengen/agent/settings.json",
		"sub/.Tengen2/sessions/old",
		"sub/old.jsonl.queue",
		"sub/.pi-square-debug/agent/data",
	];
	for (const name of kept) await put(name);
	const artifact = await put("sub/report.txt");
	await clearDefaultArtifacts(root, "conversation", () => []);
	expect(existsSync(artifact)).toBe(false);
	for (const name of kept) expect(await readFile(join(root, name), "utf8")).toBe(name);
});

it("Claw 清理只删除产物，不删除记忆、工作日志和运行目录", async () => {
	const { root, put } = await fixture();
	const files = ["MEMORY.md", "2026-12-22/JOURNAL.md", "2026-12-22/.pi-square/sessions/old.jsonl"];
	for (const name of files) await put(name);
	const output = await put("2026-12-22/export.html");
	await put("2026-12-23/temp.txt");
	await clearDefaultArtifacts(root, "claw", () => []);
	expect(existsSync(output)).toBe(false);
	for (const name of files) expect(await readFile(join(root, name), "utf8")).toBe(name);
	expect(await readdir(join(root, "2026-12-23"))).toEqual([]);
});

it.each(["", uuid, ".pi-square/sessions/test.jsonl", "sub/nested/project"])(
	"工作区或会话正在占用时不删除：%s",
	async (path) => {
		const { root, put } = await fixture();
		const file = await put("answer.txt");
		await expect(clearDefaultArtifacts(root, "conversation", () => [join(root, path)])).resolves.toBe("running");
		expect(await readFile(file, "utf8")).toBe("answer.txt");
		await clearDefaultArtifacts(root, "conversation", () => []);
		expect(existsSync(file)).toBe(false);
	},
);

it("Claw 独立子进程持有会话文件锁时保留产物，交锁后可重试", async () => {
	const { root, put } = await fixture();
	const lock = await put(".pi-square/sessions/s.conversation.jsonl.owner.lock");
	const file = await put("out.txt");
	await expect(clearDefaultArtifacts(root, "claw", () => [])).resolves.toBe("running");
	expect(existsSync(file)).toBe(true);
	await rm(lock);
	await clearDefaultArtifacts(root, "claw", () => []);
	expect(existsSync(file)).toBe(false);
});

it("独立会话根的预留、操作收据与离线副本不能作为产物删除", async () => {
	const { root, put } = await fixture();
	const key = "a".repeat(64);
	const kept = [
		`store/.creating-${key}/marker`,
		`store/.offline-${key}/scratch`,
		`store/.session-admission-${key}/reservation`,
		"store/physical-operations/receipts.sqlite",
		"store/physical-operations.identity",
		"store/source.conversation.jsonl",
	];
	for (const name of kept) await put(name);
	await clearDefaultArtifacts(root, "conversation", () => []);
	for (const name of kept) expect(await readFile(join(root, name), "utf8")).toBe(name);
});

it("没有产物目录时无操作；清理中新增占用立即停止", async () => {
	const { root, put } = await fixture();
	await expect(clearDefaultArtifacts(root, "conversation", () => [])).resolves.toBeUndefined();
	const first = await put("one");
	const second = await put("two");
	const result = await clearDefaultArtifacts(root, "conversation", () =>
		existsSync(first) && existsSync(second) ? [] : [root],
	);
	expect(result).toBe("running");
	expect(await readdir(root)).toHaveLength(1);
});

it("根目录是链接时拒绝，子目录链接只移除链接本身", async () => {
	const { root, put, base } = await fixture();
	const other = join(base, "other");
	await mkdir(other);
	const file = join(other, "keep.txt");
	await writeFile(file, "untouched");
	await symlink(other, root, "junction");
	await expect(clearDefaultArtifacts(root, "conversation", () => [])).rejects.toThrow();
	expect(await readFile(file, "utf8")).toBe("untouched");
	await rm(root, { recursive: true });
	await put("remove.txt");
	await symlink(other, join(root, "linked"), "junction");
	await clearDefaultArtifacts(root, "conversation", () => []);
	expect(await readdir(root)).toEqual([]);
	expect(await readFile(file, "utf8")).toBe("untouched");
});
