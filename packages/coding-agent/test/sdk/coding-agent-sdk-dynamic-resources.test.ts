import type { RuntimeHostSession } from "@pi-square/runtime-core";
import { describe, expect, it, vi } from "vitest";
import {
	CodingAgentSdkResourceSourceAdapter,
	projectCodingAgentSkillInfo,
} from "../../src/host/coding-agent-sdk-resource-source-adapter.js";
import { CodingAgentSdkSessionCapabilityHost } from "../../src/host/sdk-session/session-capability-host.js";

import type { CodingAgentSkillSourceSnapshot } from "../../src/public-api/sdk.js";

describe("Coding Agent SDK dynamic resources", () => {
	it("adapts inline Skill content and declarative policy without a resource loader callback", async () => {
		let snapshot: CodingAgentSkillSourceSnapshot = {
			revision: 1,
			skills: [skill("dynamic-browser", "Dynamic instructions")],
			policy: { include: { nameContains: ["browser"] } },
		};
		let invalidate: (() => void) | undefined;
		const adapter = await CodingAgentSdkResourceSourceAdapter.create({
			cwd: "C:\\workspace",
			resources: { skills: [skill("ignored-static", "Ignored")] },
			skillSources: [
				{
					id: "dynamic",
					read: () => snapshot,
					subscribe: (listener) => {
						invalidate = listener;
						return () => {
							invalidate = undefined;
						};
					},
				},
			],
		});

		const initial = adapter.transformSkills({ skills: [], diagnostics: [] }).skills;
		expect(initial.map(projectCodingAgentSkillInfo)).toEqual([
			expect.objectContaining({
				name: "dynamic-browser",
				source: "sdk:dynamic",
				provenance: { kind: "provided", providerType: "sdk", providerId: "dynamic" },
			}),
		]);
		expect(initial[0]?.content).toBe("Dynamic instructions");

		snapshot = {
			revision: 2,
			skills: [skill("dynamic-search", "Updated instructions")],
			policy: { include: { nameContains: ["search"] } },
		};
		invalidate?.();
		await expect(adapter.refreshInvalidated()).resolves.toEqual({
			skillsChanged: true,
			extensionsChanged: false,
		});
		expect(adapter.transformSkills({ skills: [], diagnostics: [] }).skills.map(({ name }) => name)).toEqual([
			"dynamic-search",
		]);
		await adapter.dispose();
	});

	it("preserves explicit contribution provenance and fills it for legacy contributions", async () => {
		const adapter = await CodingAgentSdkResourceSourceAdapter.create({
			cwd: "C:\\workspace",
			resources: {
				skills: [
					{
						name: "explicit-runtime",
						description: "Explicit",
						content: "Explicit",
						provenance: { kind: "provided", providerType: "runtime", providerId: "runner" },
					},
					{ name: "legacy-sdk", description: "Legacy", content: "Legacy" },
				],
			},
		});

		const projected = adapter
			.transformSkills({ skills: [], diagnostics: [] })
			.skills.map(projectCodingAgentSkillInfo);
		expect(projected).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					name: "explicit-runtime",
					provenance: { kind: "provided", providerType: "runtime", providerId: "runner" },
				}),
				expect.objectContaining({
					name: "legacy-sdk",
					provenance: { kind: "provided", providerType: "sdk", providerId: "sdk" },
				}),
			]),
		);
		await adapter.dispose();
	});

	it("refreshes invalidated sources only before a new Turn, not while queueing input", async () => {
		const beforePrompt = vi.fn(async () => {});
		const prompt = vi.fn(async () => ({ status: "completed" as const }));
		const host = new CodingAgentSdkSessionCapabilityHost({
			readSession: () => ({ prompt }) as unknown as RuntimeHostSession,
			beforePrompt,
		});

		await host.prompt({ text: "new turn" });
		await host.prompt({ text: "queued", streamingBehavior: "steer" });

		expect(beforePrompt).toHaveBeenCalledOnce();
		expect(prompt).toHaveBeenCalledTimes(2);
	});
});

function skill(name: string, content: string) {
	return { name, description: `${name} description`, content };
}
