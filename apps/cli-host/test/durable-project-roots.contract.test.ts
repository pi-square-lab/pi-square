import { mkdir, mkdtemp, realpath, rename, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { boundFileDigest, projectInputs, projectReadTarget, workspacePath } from "../src/durable/text-binding.js";

it("受管项目和批量材料仅绑定本产品的真实目录，来源换件必须重新授权", async () => {
	const base = await realpath(await mkdtemp(join(import.meta.dirname, ".project-roots-")));
	onTestFinished(() => rm(base, { recursive: true, force: true }));
	const cwd = join(base, "work");
	const sessions = join(base, "sessions");
	const source = join(base, "source");
	const target = (root: string) => projectReadTarget(cwd, sessions, "brief.txt", root);
	await mkdir(cwd);
	await mkdir(source);
	const first = target(source);
	expect(target(source)).toBe(first);
	await rename(source, join(base, "saved"));
	await mkdir(source);
	expect(target(source)).not.toBe(first);
	for (const name of [".tengen", "Tengen2Data", "TENGEN-dev", "old.jsonl.backup"]) {
		const folder = join(base, name, "source");
		await mkdir(folder, { recursive: true });
		expect(() => target(folder)).toThrow(/Invalid pi-square storage/);
		expect(() => boundFileDigest(folder, "desktop-text")).toThrow(/Invalid pi-square storage/);
	}
	const alias = join(base, "alias");
	await symlink(join(base, ".tengen"), alias, "junction");
	expect(() => target(join(alias, "source"))).toThrow(/storage root alias/);
});

it("工作区与预选材料拒绝旧项目子目录和旁挂历史，允许普通说明", () => {
	for (const path of ["TengenData/log.txt", "a/tengen2-dev/notes.md", "a/old.jsonl", "a/old.jsonl.bak"]) {
		expect(workspacePath.safeParse(path).success).toBe(false);
	}
	expect(projectInputs.safeParse(["old.jsonl.txt"]).success).toBe(false);
	expect(projectInputs.safeParse(["brief.txt"]).success).toBe(true);
	expect(workspacePath.safeParse("examples/notes.md").success).toBe(true);
});
