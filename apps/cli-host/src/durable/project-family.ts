import { createHash, randomUUID } from "node:crypto";
import type { DurableProcessScope } from "@tengen/runtime-node/durable";

type Project = Omit<DurableProcessScope, "family">;

// 族身份分区不能代替当前授权。工作模式保持旧摘要；编程模式还必须匹配本次受信指令版本。
function identify({ subject, revision, cwd, agentId }: Project, nonce: string, version: string, codingDigest?: string) {
	const scope = JSON.stringify([
		`desktop-family-v${version}`,
		subject,
		revision,
		cwd,
		agentId,
		nonce,
		...(codingDigest ? [codingDigest] : []),
	]);
	return `p${version}-${nonce}-${createHash("sha256").update(scope).digest("hex")}`;
}

export function issueProjectFamily(project: Project, codingDigest?: string) {
	return identify(project, randomUUID(), codingDigest ? "2c" : "2", codingDigest);
}

export function projectFamily(project: Project, id: string, codingDigest?: string) {
	const match = /^p(1|2|2c)-([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})-[a-f0-9]{64}$/.exec(
		id,
	);
	if (!match) return;
	const [, version, nonce] = match;
	const coding = version === "2c";
	if ((coding && !codingDigest) || id !== identify(project, nonce, version, coding ? codingDigest : undefined)) return;
	return {
		mode: coding ? ("coding" as const) : ("work" as const),
		historyTree: version === "1" ? undefined : (true as const),
	};
}
