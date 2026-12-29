import { link, lstat, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { hasProtectedSessionStorage } from "./session-directory-protection.js";

vi.mock(import("node:fs/promises"), { spy: true });

afterEach(() => vi.clearAllMocks());

async function fixture() {
	const root = await mkdtemp(join(import.meta.dirname, ".protection-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	return root;
}

it("遇祖先链接立即拒绝，不探测链接后的子路径", async () => {
	const root = await fixture();
	const target = join(root, "target");
	await mkdir(join(target, "workspace"), { recursive: true });
	const alias = join(root, "alias");
	await symlink(target, alias, "junction");
	const workspace = join(alias, "workspace");
	expect(await hasProtectedSessionStorage(workspace, "artifacts")).toBe(true);
	expect(
		vi
			.mocked(lstat)
			.mock.calls.map(([path]) => path)
			.filter((path) => String(path).startsWith(root)),
	).toEqual([root, alias]);
	expect(vi.mocked(readdir).mock.calls.map(([path]) => path)).toEqual([]);
});

it("旧根和历史文件在任何文件系统探测前拒绝", async () => {
	const root = await fixture();
	for (const name of [".tengen", "Tengen2Data", "old.JSONL", "a.jsonl.lock", ".pi-square-root"]) {
		expect(await hasProtectedSessionStorage(join(root, name), "home")).toBe(true);
	}
	const touched = [...vi.mocked(lstat).mock.calls, ...vi.mocked(readdir).mock.calls].map(([path]) => path);
	expect(touched).toEqual([]);
});

it.each([".tengen-dev", "old.jsonl", ".pi-square", `${"b".repeat(64)}.pi`, ".pi-square-owner.json"])(
	"回收时发现嵌套的 %s 立即保护，不进入其中",
	async (name) => {
		const root = await fixture();
		const protectedDir = join(root, "inner", name);
		await mkdir(protectedDir, { recursive: true });
		expect(await hasProtectedSessionStorage(root, "artifacts")).toBe(true);
		expect(vi.mocked(readdir).mock.calls.map(([path]) => path)).not.toContain(protectedDir);
	},
);

it("仅项目本身可清理无会话的元数据；嵌套链接和硬链接阻止回收", async () => {
	const root = await fixture();
	const metadata = join(root, ".pi-square");
	await mkdir(metadata);
	const file = join(metadata, "settings.json");
	await writeFile(file, "{}");
	expect(await hasProtectedSessionStorage(root)).toBe(false);
	expect(await hasProtectedSessionStorage(root, "artifacts")).toBe(true);
	const alias = join(root, "alias");
	await symlink(metadata, alias, "junction");
	expect(await hasProtectedSessionStorage(root)).toBe(true);
	await rm(alias);
	await link(file, alias);
	expect(await hasProtectedSessionStorage(root)).toBe(true);
});
