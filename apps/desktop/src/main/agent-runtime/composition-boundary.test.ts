import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const productionSources = {
	composition: readSource("./composition.ts"),
	hostServices: readSource("./host-services.ts"),
	managed: readSource("./managed-project.ts"),
	knowledge: readSource("../knowledge/knowledge-round-controller.ts"),
	poller: readSource("../knowledge/poller.ts"),
	runtimeEntry: readSource("../runtime.ts"),
};

describe("Desktop Runtime composition boundary", () => {
	it("keeps deprecated coding-agent subpaths out of the production composition", () => {
		for (const [name, source] of Object.entries(productionSources)) {
			expect(source, name).not.toContain("@pi-square/coding-agent/legacy/");
			expect(source, name).not.toContain("@pi-square/coding-agent/runtime-host");
		}
	});

	it("rejects unbound execution without a file catalog or secondary backend", () => {
		const { composition, managed } = productionSources;
		expect(composition).not.toMatch(/HistoricalSession|LegacyExecution|DesktopRuntimeBackendPool/);
		expect(composition).toContain("sessionBackend: { createAssembly: unavailable }");
		expect(composition).toContain("resolveSessionPath: unavailable");
		expect(composition).toContain("createCodingAgentSharedModelController");
		expect(managed).toContain("createDurableProcesses(");
	});

	it("does not give knowledge polling an implicit model session", () => {
		for (const source of [productionSources.poller, productionSources.knowledge]) {
			expect(source).not.toMatch(
				/processing-session-factory|KnowledgeProcessingSessionFactory|sessionFactory\.create/,
			);
		}
		expect(productionSources.knowledge).toContain("runManagedKnowledgeRound");
	});

	it("binds mode prompts, compaction and disclosure in the managed project", () => {
		const { managed } = productionSources;
		expect(managed).toContain('getModePrompt("work")');
		expect(managed).toContain('getModePrompt("coding")');
		expect(managed).toContain("getDesktopRuntimeConfigurationService().readCompactionSettings()");
		expect(managed).toContain("getDesktopRuntimeConfigurationService().readToolDisclosureMode()");
	});

	it("does not grant the legacy in-process codemode sandbox to a managed session", () => {
		for (const source of [productionSources.composition, productionSources.managed]) {
			expect(source).not.toContain("resolveCodemodeSandboxAssets()");
		}
	});

	it("keeps the Runtime entry limited to singleton lifecycle ownership", () => {
		expect(productionSources.runtimeEntry).toContain("DesktopRuntimeController");
		expect(productionSources.runtimeEntry).not.toContain("CatalogRoutedRuntimeHostSessionBackend");
		expect(productionSources.runtimeEntry).not.toContain("DesktopRuntimeSessionCatalog");
	});
});

function readSource(relativePath: string): string {
	return readFileSync(new URL(relativePath, import.meta.url), "utf8");
}
