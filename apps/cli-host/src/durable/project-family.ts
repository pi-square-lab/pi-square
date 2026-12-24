import { createHash, randomUUID } from "node:crypto";
import type { DurableProcessScope } from "@tengen/runtime-node/durable";

type Project = Omit<DurableProcessScope, "family">;

// 与旧的固定 ID 一样，这只是从已授权项目派生的身份，不代替当前租约或存储归属核验。
function identify({ subject, revision, cwd, agentId }: Project, nonce: string, version: string) {
	const scope = JSON.stringify([`desktop-family-v${version}`, subject, revision, cwd, agentId, nonce]);
	return `p${version}-${nonce}-${createHash("sha256").update(scope).digest("hex")}`;
}

export function issueProjectFamily(project: Project) {
	return identify(project, randomUUID(), "2");
}

export function matchesProjectFamily(project: Project, id: string) {
	const match = /^p([12])-([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})-[a-f0-9]{64}$/.exec(
		id,
	);
	return !!match && id === identify(project, match[2], match[1]);
}

export function supportsHistoryTree(scope: DurableProcessScope) {
	return scope.family.startsWith("p2-") && matchesProjectFamily(scope, scope.family);
}
