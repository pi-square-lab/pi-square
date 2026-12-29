import type { PromptResourceRef } from "@pi-square/runtime-core";
import type { Skill } from "../skills/contracts.js";
import { createSkillHookContribution, readSkillInvocationDocument } from "../skills/skill-document.js";
import type { PromptResourceExpansion, PromptResourceExpansionDependencies } from "./contracts.js";

function skillBlock(skill: Skill, body: string) {
	return `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\n${body}\n</skill>`;
}

/** 仅供已按产品策略选定的静态资源。无 Hook 宿主不能忽略贡献后继续。 */
export function captureStaticSkillPrompt(skill: Skill) {
	const { name, injection, contribution } = captureSkillPrompt(skill);
	if (contribution) throw new Error("Unsupported static Skill document");
	return Object.freeze({ name, injection });
}

/** 只物化已发现的同版文档；贡献仍需由受信宿主单独校验和授权。 */
export function captureSkillPrompt(skill: Skill) {
	let document: ReturnType<typeof readSkillInvocationDocument>;
	try {
		document = readSkillInvocationDocument(skill);
	} catch {
		// YAML 诊断可能带入私有文档片段，不将解析器原文交给宿主。
		throw new Error("Invalid static Skill document");
	}
	const body = document.body.trim();
	if (
		!body ||
		(document.declaredName !== undefined && document.declaredName !== skill.name) ||
		!skill.name.trim() ||
		skill.name !== skill.name.trim() ||
		!skill.filePath ||
		!skill.baseDir
	)
		throw new Error("Unsupported static Skill document");
	return Object.freeze({
		name: skill.name,
		body,
		injection: skillBlock(skill, body),
		contribution: createSkillHookContribution(skill, document),
	});
}

function expandPromptResource(
	text: string,
	promptRef: PromptResourceRef,
	dependencies: PromptResourceExpansionDependencies,
	options: { structured: boolean; legacyArgs?: string },
): PromptResourceExpansion {
	const name = promptRef.name.trim();
	const skill = dependencies.resourceLoader.getSkills().skills.find((candidate) => candidate.name === name);
	if (!skill) {
		console.info("[skills] expand miss", { kind: promptRef.kind, name });
		return options.structured ? { text, promptRef } : { text };
	}

	try {
		const document = readSkillInvocationDocument(skill);
		const body = document.body.trim();
		const hookContribution = createSkillHookContribution(skill, document);
		console.info("[skills] expand", {
			kind: "skill",
			name: skill.name,
			source: skill.source,
			path: skill.filePath,
			hasArgs: Boolean(options.legacyArgs),
		});
		return {
			text,
			skillInjection: skillBlock(skill, body),
			skill: { name: skill.name, provenance: skill.provenance, body },
			promptResourceHookContribution: hookContribution,
			// Keep the established public field populated for external resolvers/consumers.
			skillHookContribution: hookContribution,
			promptRef,
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		console.info("[skills] expand error", {
			kind: "skill",
			name: skill.name,
			path: skill.filePath,
			error: message,
		});
		dependencies.emitError?.({
			extensionPath: skill.filePath,
			event: "skill_expansion",
			error: message,
		});
		return options.structured ? { text, promptRef } : { text };
	}
}

export function expandPromptResourceReference(
	text: string,
	promptRef: PromptResourceRef,
	dependencies: PromptResourceExpansionDependencies,
): PromptResourceExpansion {
	const name = promptRef.name.trim();
	if (!name) throw new Error("Prompt resource name must not be empty");
	return expandPromptResource(text, { ...promptRef, name }, dependencies, { structured: true });
}

export function expandPromptResourceCommand(
	text: string,
	dependencies: PromptResourceExpansionDependencies,
): PromptResourceExpansion {
	const prefix = "/skill:";
	if (!text.startsWith(prefix)) return { text };

	const rest = text.slice(prefix.length);
	const separator = rest.match(/[\s]/);
	const name = separator ? rest.slice(0, separator.index) : rest;
	const args = separator ? rest.slice(separator.index).trim() : "";
	return expandPromptResource(text, { kind: "skill", name }, dependencies, { structured: false, legacyArgs: args });
}
