import { expect, it } from "vitest";
import { issueProjectBranch, issueProjectFamily, projectBranch, projectFamily } from "../src/durable/project-family.js";

const scope = { subject: "test", agentId: "agent", revision: "one", cwd: process.cwd() };

it.each(["work", "coding"])("%s 分支只定位一个原模式的物理根，不能充当新族", (mode) => {
	const digest = mode === "coding" ? "a".repeat(64) : undefined;
	const root = issueProjectFamily(scope, digest);
	const child = issueProjectBranch(root);
	expect(child.length).toBeLessThanOrEqual(128);
	expect(projectBranch(scope, child, digest)).toMatchObject({ familyId: root });
	expect(projectBranch({ ...scope, subject: "unrelated" }, child, digest)).toBeUndefined();
	expect(projectBranch(scope, `${child}.extra`, digest)).toBeUndefined();
	expect(projectFamily(scope, child, digest)).toBeUndefined();
	expect(() => issueProjectBranch(child)).toThrow();
	const planned = issueProjectFamily(scope, digest, true);
	const branch = issueProjectBranch(planned);
	expect(projectBranch(scope, branch, digest)?.familyId).toBe(planned);
	expect(projectBranch(scope, branch.replace(/^p3/, "p2"), digest)).toBeUndefined();
	expect(() => issueProjectBranch(branch)).toThrow();
	if (digest) expect(projectBranch(scope, child, "b".repeat(64))).toBeUndefined();
});

it.each(["work", "coding"] as const)("%s 新计划项目不能借旧版本身份重开，旧版不自动启用计划", (mode) => {
	const digest = mode === "coding" ? "a".repeat(64) : undefined;
	const legacy = issueProjectFamily(scope, digest);
	const planned = issueProjectFamily(scope, digest, true);
	expect(projectFamily(scope, legacy, digest)).toEqual({ mode, historyTree: true, planMode: false });
	expect(projectFamily(scope, planned, digest)).toEqual({ mode, historyTree: true, planMode: true });
	expect(projectFamily(scope, planned.replace(/^p3/, "p2"), digest)).toBeUndefined();
	expect(projectFamily(scope, legacy.replace(/^p2/, "p3"), digest)).toBeUndefined();
	expect(projectFamily({ ...scope, revision: "other" }, planned, digest)).toBeUndefined();
	if (digest) expect(projectFamily(scope, planned, "b".repeat(64))).toBeUndefined();
});
