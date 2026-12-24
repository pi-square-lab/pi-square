import { expect, it } from "vitest";
import { issueProjectFamily, projectFamily } from "../src/durable/project-family.js";

const scope = { subject: "test", agentId: "agent", revision: "one", cwd: process.cwd() };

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
