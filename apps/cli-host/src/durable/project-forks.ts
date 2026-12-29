import { join } from "node:path";
import type { DurableProcessScope } from "@pi-square/runtime-node/durable";
import { type DurableForkDirectory, durableFamilyPath } from "@pi-square/runtime-pi-durable/offline";
import { issueProjectBranch, projectBranch } from "./project-family.js";

export function projectForkDirectory(
	directory: string,
	project: Omit<DurableProcessScope, "family">,
	codingDigest?: string,
): DurableForkDirectory {
	function route(id: string) {
		const branch = projectBranch(project, id, codingDigest);
		if (!branch) return;
		return { familyId: branch.familyId, path: join(directory, branch.file) };
	}
	return {
		allocate({ familyId }) {
			const sessionId = issueProjectBranch(familyId);
			const child = route(sessionId);
			if (child?.familyId !== familyId) throw new Error("Untrusted project fork");
			return { sessionId, path: child.path };
		},
		resolve(id, path) {
			const child = route(id);
			if (!child || path !== child.path) return;
			return { familyId: child.familyId, familyPath: durableFamilyPath(directory, child.familyId) };
		},
	};
}
