import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { registerTurnChangesIpc } from "./turn-changes.js";

const fixture = vi.hoisted(() => ({
	handlers: new Map<string, (event: unknown, request: unknown) => Promise<unknown>>(),
	resolveManagedSession: vi.fn(),
	managedHistorySignal: vi.fn(),
	readDesktopHistoryPage: vi.fn(),
	resolveSearchAccess: vi.fn(),
	readOnlyRecordsFor: vi.fn(),
	onTeamClaim: vi.fn(),
}));
vi.mock("electron", () => ({
	ipcMain: {
		handle: fixture.handlers.set.bind(fixture.handlers),
		removeHandler: fixture.handlers.delete.bind(fixture.handlers),
	},
}));
vi.mock("../ssh/ssh-runtime.js", () => ({ getSshConnection: vi.fn() }));
vi.mock("../runtime.js", () => ({ getSharedRuntime: () => fixture }));
vi.mock("../conversations/desktop-conversation-service.js", () => ({ getDesktopConversationService: () => fixture }));
vi.mock("../i18n/index.js", () => ({ mainT: (key: string) => key }));
vi.mock("@pi-square/coding-agent/config", () => ({ getPiSquareHomePath: () => import.meta.dirname }));

it("审阅入口拒绝非布尔强制覆盖，未提交的渲染端变更不能生成差异或回滚", async () => {
	const cwd = import.meta.dirname;
	const sessionPath = join(cwd, "logical-branch");
	fixture.resolveManagedSession.mockRejectedValue(new Error("Unexpected directory lookup"));
	fixture.managedHistorySignal.mockReturnValue(new AbortController().signal);
	fixture.resolveSearchAccess.mockResolvedValue({ readHistory: true, resume: true });
	fixture.readDesktopHistoryPage.mockResolvedValue({ entries: [], total: 0, revision: 0 });
	onTestFinished(registerTurnChangesIpc({ isDestroyed: () => true } as never));
	const diff = fixture.handlers.get("pi-square:turn-changes:get-file-diff")!;
	const apply = fixture.handlers.get("pi-square:turn-changes:apply-files")!;
	const item = { path: "sample", oversized: true };
	const request = { sessionPath, cwd, turnId: "t", paths: [item.path], direction: "revert", items: [item] };
	await expect(apply(undefined, { ...request, force: "false" })).rejects.toThrow(/force/);
	await expect(apply(undefined, { ...request, paths: [false] })).rejects.toThrow(/path/);
	fixture.resolveManagedSession.mockResolvedValue({ path: sessionPath, cwd, id: "family", agentId: "agent" });
	await expect(diff(undefined, { ...request, path: item.path, item })).resolves.toEqual({ status: "not-found" });
	await expect(apply(undefined, request)).rejects.toThrow(/managedProjectRejected/);
});
