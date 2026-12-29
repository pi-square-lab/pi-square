import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { CONFIG_DIR_NAME } from "@pi-square/coding-agent/config";
import { captureStaticSkillPrompt } from "@pi-square/coding-agent/resources";
import { type BrowserWindow, dialog } from "electron";
import { getBuiltinSkillPaths } from "../builtin-skills.js";
import { mainT } from "../i18n/index.js";
import { pluginAgentContributionService, pluginSystemCatalog } from "../plugins/plugin-catalog.js";
import { buildPluginSkillSources, findPluginSkillSource } from "../skills/skill-provenance.js";
import { getSkillBaseDir, readSkillsManifest } from "../skills/skill-service.js";
import { createDesktopSkillResourceRuntime } from "./resource-runtime.js";

async function currentSkill(cwd: string, name: string, signal: AbortSignal) {
	// 用技能目录同一发现器和项目启停策略；只刷新 Skill，不解析安装包、加载扩展或遍历通用 Agent 目录。
	const loader = createDesktopSkillResourceRuntime({ cwd, includeAgentSkills: false, additionalSkillPaths: [] });
	const builtin = getBuiltinSkillPaths();
	const contributions = pluginAgentContributionService.buildRuntimeConfig()?.skillPathContributions ?? [];
	// 只接受系统清单内已启用、已授权且显式发布的单个 Skill，不能用同名安装包或开发链接替换。
	const system = contributions.flatMap(({ pluginId, paths }) => {
		if (!paths.length || !pluginSystemCatalog.has(pluginId)) return [];
		const dir = join(pluginSystemCatalog.rootPath(pluginId), "agent", "skills", name);
		return paths.includes(dir) ? [dir] : [];
	});
	await loader.setAdditionalSkillPaths([getSkillBaseDir(), ...builtin, ...system], signal);
	const { skills, diagnostics } = loader.getSkills();
	const skill = skills.find((candidate) => candidate.name === name);
	if (!skill || diagnostics.some(({ collision }) => collision?.name === name)) return;
	const { filePath, baseDir } = skill;
	const plugin = findPluginSkillSource(filePath, buildPluginSkillSources(contributions, new Map()));
	const preset = system.includes(baseDir);
	if (!preset && (plugin || skill.provenance?.kind === "provided")) return;
	const installed = readSkillsManifest()[name];
	const managed =
		installed?.name === name &&
		(installed.source === "market" || (installed.source === "custom" && !installed.provenance));
	if (
		basename(baseDir) !== name ||
		(!preset &&
			!builtin.includes(baseDir) &&
			!(managed && dirname(baseDir) === getSkillBaseDir()) &&
			!(skill.source === "project" && dirname(baseDir) === join(cwd, CONFIG_DIR_NAME, "skills"))) ||
		filePath !== join(baseDir, "SKILL.md") ||
		(await realpath(filePath)) !== filePath
	)
		return;
	const stat = await lstat(filePath);
	if (!stat.isFile() || stat.nlink !== 1) return;
	captureStaticSkillPrompt(skill);
	return skill;
}

/** 只为本轮明确选取的静态材料确认；不改变原项目、模型或工具授权。 */
export function coexistSkills(window: BrowserWindow, cwd: string, model: string, endpoint: string, verify: () => void) {
	return async (_family: string, name: string, signal: AbortSignal) => {
		const check = () => {
			signal.throwIfAborted();
			verify();
			if (window.isDestroyed()) throw new Error("Skill window unavailable");
		};
		check();
		const selected = await currentSkill(cwd, name, signal);
		if (!selected) return [];
		check();
		const { response } = await dialog.showMessageBox(window, {
			type: "question",
			message: mainT("runtime.managedSkillConfirm"),
			detail: mainT("runtime.managedSkillScope", { cwd, name, file: selected.filePath, model, endpoint }),
			buttons: [mainT("runtime.managedSkillAllow"), mainT("runtime.cancelManagedProject")],
			defaultId: 1,
			cancelId: 1,
			signal,
		});
		if (response !== 0) return [];
		check();
		const current = await currentSkill(cwd, name, signal);
		check();
		return isDeepStrictEqual(selected, current) ? [selected] : [];
	};
}
