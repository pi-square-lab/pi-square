// @vitest-environment jsdom
import type { InstalledPlugin, MarketplaceSource, OpenMarketplaceSourceSnapshot } from "@preload/api";
import { i18n, initI18n } from "@shared/i18n";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { AbilityCard } from "../components/AbilityCard";
import { PluginManageView } from "../components/manage/PluginManageView";
import { PluginPermissionPrompt } from "../components/PluginPermissionPrompt";
import type { PluginAbility } from "../types";
import { useAbilitiesModel } from "./useAbilitiesModel";

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("@shared/store/atoms", async () => {
	const { atom } = await import("jotai");
	return { languageAtom: atom("en"), pluginI18nByIdAtom: atom({}), confirmDialogAtom: atom(null) };
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

function Marketplace() {
	const model = useAbilitiesModel();
	const plugins = model.items.filter((item): item is PluginAbility => item.type === "plugin");
	return (
		<>
			{plugins.filter((item) => item.fromMarket).map((item) => (
				<AbilityCard key={item.id} item={item} model={model} />
			))}
			<PluginManageView
				plugins={plugins.filter((item) => item.installed)}
				model={model}
				onOpenHome={vi.fn()}
				onOpenDetail={vi.fn()}
			/>
			<PluginPermissionPrompt model={model} />
		</>
	);
}

it.each([false, true])("同版本首次安装与升级都按真实制品授权，再移除恢复随包版（在线选中更高版本：%s）", async (newer) => {
	const repository = "https://github.com/pi-square-lab/pi-square-marketplace";
	const source: MarketplaceSource = {
		id: "pi-square-official", name: "pi-square", type: "github", repository, ref: "gh-pages",
		archiveUrl: `${repository}/archive/refs/heads/gh-pages.zip`, enabled: true, builtin: true,
		autoUpdate: false, priority: 100, createdAt: "2026-12-29", updatedAt: "2026-12-29",
	};
	const origin = {
		kind: "github-marketplace" as const, sourceId: source.id, marketplace: "pi-square-marketplace", marketplaceVersion: "1",
		repository, ref: source.ref,
	};
	const bundled: InstalledPlugin = {
		id: "git", name: "Git", version: "0.8.0", activeVersion: "0.8.0", pluginApiVersion: "^2.17.0",
		entryUrl: "pi-square-plugin://git/dist/mf-manifest.json", moduleFederation: { remoteName: "git", expose: "./plugin" },
		styleUrls: [], permissions: ["workspace.read"], grantedPermissions: ["workspace.read"],
		allowedNetworkHosts: [], allowedBrowserHosts: [], declaredCommands: ["git"], grantedCommandNames: ["git"],
		defaultLocale: "en", locales: {}, enabled: true, required: false, installedAt: "", updatedAt: "",
		source: "system", trustLevel: "official", rootPath: "/system-plugins/git",
	};
	let current = bundled;
	let version = bundled.version;
	const catalog = async () => {
		const snapshot: OpenMarketplaceSourceSnapshot = {
			source, sourceId: source.id, repository, marketplaceVersion: "1", stale: false, syncedAt: source.updatedAt,
			abilities: [{
				type: "plugin", slug: "git", name: "Git", description: "", version, configVersion: 1,
				author: "pi-square", license: "", category: "", tags: [], icon: "", origin,
				config: { permissions: bundled.permissions, commands: bundled.declaredCommands }, detail: {},
			}],
		};
		return { sources: [source], snapshots: [snapshot], abilities: snapshot.abilities, failedSourceIds: [] };
	};
	let onUpdate!: () => void;
	const install: typeof window.piSquare.abilities.installOpenAbility = async (type, slug, sourceId) => {
		if (type !== "plugin" || slug !== bundled.id || sourceId !== source.id) throw new Error("Unexpected source");
		const refreshed = newer && current.source === "remote";
		const activeVersion = refreshed ? "0.11.0" : version;
		current = {
			...bundled, source: "remote", trustLevel: "community",
			entryUrl: `${bundled.entryUrl}?reload=${activeVersion}-install`,
			marketplaceOrigin: refreshed ? { ...origin, marketplaceVersion: "2" } : origin,
			activeVersion, version: activeVersion, enabled: false, grantedPermissions: [], grantedCommandNames: [],
			permissions: refreshed ? ["workspace.read", "network.fetch"] : bundled.permissions,
			declaredCommands: refreshed ? ["git", "git-lfs"] : bundled.declaredCommands,
		};
	};
	const applySetup: typeof window.piSquare.plugins.applySetup = async (id, input, entryUrl) => {
		if (id !== current.id || current.source !== "remote" || entryUrl !== current.entryUrl)
			throw new Error("Unexpected plugin installation");
		current = { ...current, enabled: input.enabled, grantedPermissions: input.grantedPermissions, grantedCommandNames: input.grantedCommands };
		return current;
	};
	vi.stubGlobal("piSquare", {
		abilities: {
			getLedger: async () => current.source === "system" ? {} : { "plugin:git": { version: current.version, installedAt: "", origin } },
			listLocalPresentations: async () => ({}), getOpenMcpSetupStatus: async () => ({}),
			listOpenMarketplaces: catalog, onOpenMarketplacesUpdated: (listener: () => void) => {
				onUpdate = listener;
				return () => undefined;
			},
			installOpenAbility: install,
		},
		plugins: { listAll: async () => [current], applySetup, uninstall: async () => { current = bundled; } },
		skills: { getMarketManifest: async () => ({}), list: async () => [] },
		mcp: { get: async () => ({ mcpServers: {} }) },
	});
	initI18n();
	await i18n.changeLanguage("en");
	const user = userEvent.setup();
	render(<Marketplace />);
	await user.click(await screen.findByRole("button", { name: "Add" }));
	const authorize = async (refreshed = false) => {
		const dialog = within(await screen.findByRole("dialog"));
		const switches = dialog.getAllByRole("switch");
		expect(switches).toHaveLength(refreshed ? 5 : 3);
		for (const control of switches) expect(control.getAttribute("aria-checked")).toBe("false");
		if (refreshed) {
			expect(dialog.getByText("git-lfs")).toBeTruthy();
			expect(dialog.getByText(i18n.t("abilities:permission.networkFetch"))).toBeTruthy();
		}
		await user.click(dialog.getByRole("switch", { name: /Enable plugin/ }));
		await user.click(dialog.getByRole("switch", { name: i18n.t("abilities:permission.workspaceRead") }));
		await user.click(dialog.getByRole("button", { name: i18n.t("common:actions.confirm") }));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(current).toMatchObject({ enabled: true, grantedPermissions: ["workspace.read"], grantedCommandNames: [] });
	};
	await authorize();
	expect(current).toMatchObject({ source: "remote", marketplaceOrigin: origin, version: bundled.version });
	version = "0.10.0";
	onUpdate();
	await user.click(await screen.findByRole("button", { name: "Update" }));
	await authorize(newer);
	expect(current.activeVersion).toBe(newer ? "0.11.0" : "0.10.0");
	await user.click(screen.getByRole("button", { name: "Remove" }));
	await screen.findByRole("button", { name: "Add" });
	expect(current.source).toBe("system");
	expect(screen.getByText("v0.8.0")).toBeTruthy();
	expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
});
