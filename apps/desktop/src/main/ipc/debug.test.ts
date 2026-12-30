import { join } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { registerDebugIpc } from "./debug.js";

const mocks = vi.hoisted(() => ({
	handlers: new Map<string, (event: unknown, path: string) => Promise<unknown>>(),
	resolveManagedSession: vi.fn(),
	managedHistorySignal: vi.fn(),
	readDesktopHistoryPage: vi.fn(),
	resolveSearchAccess: vi.fn(),
	onTeamClaim: vi.fn(),
	readOnlyRecordsFor: vi.fn(),
}));
vi.mock("electron", () => ({
	ipcMain: {
		handle: mocks.handlers.set.bind(mocks.handlers),
		removeHandler: mocks.handlers.delete.bind(mocks.handlers),
	},
}));
vi.mock("../debug-writer.js", () => ({ clearDebugDir: vi.fn(), listRequestFiles: vi.fn() }));
vi.mock("../runtime.js", () => ({ getSharedRuntime: () => mocks }));
vi.mock("../conversations/desktop-conversation-service.js", () => ({ getDesktopConversationService: () => mocks }));
vi.mock("../i18n/index.js", () => ({ mainT: (key: string) => key }));

const cwd = import.meta.dirname;
const path = join(cwd, "logical-branch");
const parse = (source: string) => mocks.handlers.get("pi-square:debug:parse-tool-calls")!(undefined, source);

beforeEach(() => {
	vi.clearAllMocks();
	mocks.resolveManagedSession.mockResolvedValue({ id: "child", path, agentId: "agent", cwd });
	mocks.managedHistorySignal.mockReturnValue(new AbortController().signal);
	mocks.resolveSearchAccess.mockResolvedValue({ readHistory: true });
	return registerDebugIpc();
});

it("调试面板读取逻辑分支，跨页关联已提交工具结果并保留待决项", async () => {
	mocks.readDesktopHistoryPage.mockImplementation(async (_path: string, { before }: { before?: string }) =>
		before === "older"
			? {
					revision: 3,
					total: 2,
					entries: [
						{
							type: "message",
							message: {
								role: "assistant",
								timestamp: 1,
								content: [
									{ type: "toolCall", id: "a", name: "read", arguments: { path: "sample" } },
									{ type: "toolCall", id: "b", name: "write", arguments: {} },
								],
							},
						},
					],
				}
			: {
					revision: 3,
					total: 2,
					before: "older",
					entries: [
						{
							type: "message",
							message: {
								role: "toolResult",
								toolCallId: "a",
								isError: true,
								content: [{ type: "text", text: "denied" }],
							},
						},
					],
				},
	);
	await expect(parse(path)).resolves.toEqual([
		{
			id: "1",
			toolName: "read",
			toolCallId: "a",
			timestamp: new Date(1).toISOString(),
			args: { path: "sample" },
			result: [{ type: "text", text: "denied" }],
			isError: true,
		},
		{
			id: "2",
			toolName: "write",
			toolCallId: "b",
			timestamp: new Date(1).toISOString(),
			args: {},
			result: undefined,
			isError: false,
		},
	]);
});

it("旧文件和产品目录在查目录前拒绝，查询期间被 Team 接管时不交付结果", async () => {
	const queried: string[] = [];
	mocks.resolveManagedSession.mockImplementation(async (source: string) => {
		queried.push(source);
		return { id: "child", path, agentId: "agent", cwd };
	});
	await expect(parse(join(cwd, "old.jsonl"))).rejects.toThrow();
	await expect(parse(join(cwd, ".tengen2", "session.sqlite"))).rejects.toThrow();
	expect(queried).toEqual([]);
	const subscriptions = new Set<() => void>();
	mocks.onTeamClaim.mockImplementationOnce((_path, listener) => {
		subscriptions.add(listener);
		return () => subscriptions.delete(listener);
	});
	mocks.readDesktopHistoryPage.mockImplementationOnce(async () => {
		for (const claim of subscriptions) claim();
		return { revision: 1, total: 0, entries: [] };
	});
	await expect(parse(path)).rejects.toThrow();
	expect(queried).toEqual([path]);
	expect(subscriptions.size).toBe(0);
});
