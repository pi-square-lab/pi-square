import { join } from "node:path";
import { CONFIG_DIR_NAME } from "@pi-square/coding-agent/config";
import { parseSkillBlock } from "@pi-square/coding-agent/resources";
import { z } from "zod";
import { RUNTIME_CANARY_FIRST_PROMPT, RUNTIME_CANARY_MODEL_ID, RUNTIME_CANARY_SKILL_MARKER } from "./contracts.js";

export const canarySkillName = "runtime-canary";
export const canarySkillBody = `# Runtime Canary\n\nPreserve this host skill marker: ${RUNTIME_CANARY_SKILL_MARKER}.`;
export const canarySkillPrompt = `${RUNTIME_CANARY_FIRST_PROMPT} @skill:${canarySkillName}`;
export const canarySkillDir = (workspace: string) => join(workspace, CONFIG_DIR_NAME, "skills", canarySkillName);

const user = z.object({
	role: z.literal("user"),
	content: z.tuple([z.object({ type: z.literal("input_text"), text: z.string() })]),
});
const request = z.object({ model: z.literal(RUNTIME_CANARY_MODEL_ID), input: z.array(z.unknown()) });

/** 材料独占一个输入块，不接受目录描述、用户自报、错项目或续问中的旧标记。 */
export function verifyCanarySkillTurn(workspace: string, providerRequests: string) {
	const rows = providerRequests
		.split(/\r?\n/)
		.filter(Boolean)
		.map((line) => request.parse(JSON.parse(line)));
	const marked = rows.filter((row) => JSON.stringify(row).includes(RUNTIME_CANARY_SKILL_MARKER));
	if (marked.length !== 1) throw new Error("Expected one Canary Skill request");
	const input = marked[0].input;
	const block = parseSkillBlock(user.parse(input.at(-2)).content[0].text);
	const dir = canarySkillDir(workspace);
	if (
		block?.name !== canarySkillName ||
		block.location !== join(dir, "SKILL.md") ||
		block.userMessage ||
		block.content !== `References are relative to ${dir}.\n\n${canarySkillBody}` ||
		user.parse(input.at(-1)).content[0].text !== canarySkillPrompt ||
		JSON.stringify(input.slice(0, -2)).includes(RUNTIME_CANARY_SKILL_MARKER)
	)
		throw new Error("Unverified Canary project Skill turn");
}
