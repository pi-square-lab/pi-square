import { channel } from "node:diagnostics_channel";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { FOUNDATION_FILESYSTEM_CAPABILITIES } from "@tengen-agent/capability-sdk/foundation";
import { expect, it, onTestFinished, vi } from "vitest";
import {
	createEditTool,
	createNodeFileReadSession,
	createNodeFileToolRegistrations,
	createWriteTool,
	writeManagedLocalFile,
} from "../../../src/coding/index.js";
import { createLocalMutationHost } from "../../../src/coding/shared/local-file-mutation.js";

vi.mock("node:fs/promises", async (importOriginal) => {
	const real = await importOriginal<typeof fs>();
	return { ...real, rm: vi.fn(real.rm), open: vi.fn(real.open), link: vi.fn(real.link) };
});

const request = { sessionId: "test", turnId: "turn", toolCallId: "op", signal: new AbortController().signal };
const conflict = { details: { code: "file_revision_conflict", retryable: false } };
async function setup() {
	const cwd = await fs.mkdtemp(join(import.meta.dirname, ".mutation-"));
	onTestFinished(() => fs.rm(cwd, { recursive: true, force: true }));
	const file = join(cwd, "notes.txt");
	const session = createNodeFileReadSession({ cwd, sessionId: request.sessionId });
	onTestFinished(() => session.dispose());
	const host = createLocalMutationHost(cwd, session);
	return { cwd, file, session, host };
}

it("受管新建按规范路径授权，只创建一次；未指定 createOnly 时仍可覆盖", async () => {
	const { cwd, file } = await setup();
	const write = {
		path: file,
		signal: request.signal,
		async authorize(canonical: string) {
			if (canonical !== file) throw new Error("Unexpected target");
		},
	};
	await writeManagedLocalFile({ ...write, content: "first", createOnly: true });
	expect(await fs.readFile(file, "utf8")).toBe("first");
	await expect(writeManagedLocalFile({ ...write, content: "second", createOnly: true })).rejects.toMatchObject(
		conflict,
	);
	expect(await fs.readFile(file, "utf8")).toBe("first");
	await writeManagedLocalFile({ ...write, content: "updated" });
	expect(await fs.readFile(file, "utf8")).toBe("updated");
	expect(await fs.readdir(cwd)).toEqual(["notes.txt"]);
});

it.each(["file", "symlink", "dangling", "hardlink", "directory"])(
	"受管新建拒绝已占用的叶子 %s，不打开文件或跟随链接授权",
	async (kind) => {
		const { file, cwd } = await setup();
		const original = join(cwd, "other.txt");
		await fs.writeFile(original, "untouched");
		if (kind === "directory") await fs.mkdir(file);
		else if (kind === "hardlink") await fs.link(original, file);
		else if (kind === "file") await fs.writeFile(file, "existing");
		else await fs.symlink(kind === "dangling" ? join(cwd, "missing") : original, file, "file");
		vi.mocked(fs.open).mockRejectedValue(Object.assign(new Error("Unexpected open"), { code: "EACCES" }));
		onTestFinished(() => {
			vi.mocked(fs.open).mockReset();
		});
		await expect(
			writeManagedLocalFile({
				path: file,
				content: "new",
				createOnly: true,
				signal: request.signal,
				async authorize() {
					throw new Error("Unexpected authorization");
				},
			}),
		).rejects.toMatchObject(conflict);
		expect(await fs.readFile(original, "utf8")).toBe("untouched");
		if (kind === "file") expect(await fs.readFile(file, "utf8")).toBe("existing");
	},
);

it.each(["create", "replace-parent"])("受管新建审批期间目标变化 %s 不发布", async (change) => {
	const { cwd } = await setup();
	const parent = join(cwd, "output");
	const path = join(parent, "notes.txt");
	await fs.mkdir(parent);
	const authorize = vi
		.fn(async () => {})
		.mockImplementationOnce(async () => {
			if (change === "create") await fs.writeFile(path, "other");
			else {
				await fs.rename(parent, `${parent}.original`);
				await fs.mkdir(parent);
			}
		});
	await expect(
		writeManagedLocalFile({ path, content: "mine", createOnly: true, signal: request.signal, authorize }),
	).rejects.toMatchObject(conflict);
	if (change === "create") expect(await fs.readFile(path, "utf8")).toBe("other");
	else expect(await fs.readdir(parent)).toEqual([]);
});

it("受管新建审批拒绝或暂存后撤权均不发布", async () => {
	const { file, cwd } = await setup();
	const controller = new AbortController();
	const write = { path: file, content: "mine", createOnly: true as const, signal: controller.signal };
	const denied = new Error("Permission revoked");
	await expect(
		writeManagedLocalFile({
			...write,
			authorize: async () => {
				throw denied;
			},
		}),
	).rejects.toBe(denied);
	await expect(
		writeManagedLocalFile({
			...write,
			async authorize() {
				if ((await fs.readdir(cwd)).some((name) => name.endsWith(".tmp"))) controller.abort(denied);
			},
		}),
	).rejects.toBe(denied);
	expect(await fs.readdir(cwd)).toEqual([]);
});

it.each(["occupied", "unconfirmed"])("受管新建独占发布遇到 %s 不覆盖或伪造成功", async (fault) => {
	const { file, cwd } = await setup();
	const real = await vi.importActual<typeof fs>("node:fs/promises");
	const ioError = Object.assign(new Error("Lost acknowledgement"), { code: "EIO" });
	vi.mocked(fs.link).mockImplementationOnce(async (source, target) => {
		if (fault === "occupied") await fs.writeFile(target, "other", { flag: "wx" });
		await real.link(source, target);
		throw ioError;
	});
	const result = writeManagedLocalFile({
		path: file,
		content: "mine",
		createOnly: true,
		signal: request.signal,
		authorize: async () => {},
	});
	if (fault === "occupied") await expect(result).rejects.toMatchObject(conflict);
	else await expect(result).rejects.toBe(ioError);
	expect(await fs.readFile(file, "utf8")).toBe(fault === "occupied" ? "other" : "mine");
	expect(await fs.readdir(cwd)).toEqual(["notes.txt"]);
});

it.each(["write", "edit"])("%s 校验真实文件的路径策略，拒绝后不通知变更", async (name) => {
	const { cwd, file } = await setup();
	await fs.writeFile(file, "old");
	const path = join(cwd, "alias.txt");
	await fs.symlink(file, path, "file");
	const changes: string[] = [];
	const options = {
		pathPolicy: { getRejectionReason: (p: string) => (p === file ? "protected" : undefined) },
		onFileMutated: () => {
			changes.push("written");
		},
	};
	const tool = name === "write" ? createWriteTool(cwd, options) : createEditTool(cwd, options);
	await expect(
		tool.execute({ ...request, input: { path, content: "new", oldText: "old", newText: "new" } }),
	).rejects.toThrow("protected");
	expect(await fs.readFile(file, "utf8")).toBe("old");
	expect(changes).toEqual([]);
});

it("两次读取同一修订仅一次能提交，重读成功且不留下临时文件", async () => {
	const { host, file, cwd } = await setup();
	await fs.writeFile(file, "old");
	const a = host.bindOperations(request),
		b = host.bindOperations(request);
	const [one, two] = await Promise.all([a.readFile(file), b.readFile(file)]);
	const results = await Promise.allSettled([a.writeFile(file, "first", one), b.writeFile(file, "second", two)]);
	expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
	expect(results.find((r) => r.status === "rejected")).toMatchObject({ reason: conflict });
	const c = host.bindOperations(request);
	await c.writeFile(file, "third", await c.readFile(file));
	expect(await fs.readFile(file, "utf8")).toBe("third");
	expect(await fs.readdir(cwd)).toEqual(["notes.txt"]);
});

it("同会话读写共用配额，饱和后取消不创建目录，释放后可重新写入", async () => {
	const { session, cwd } = await setup();
	const policy = { getRejectionReason: () => undefined };
	const tool = createNodeFileToolRegistrations({
		cwd,
		readSession: session,
		editPathPolicy: policy,
		writePathPolicy: policy,
	}).find((r) => r.tool.name === "write")?.tool;
	if (!tool) throw new Error("Missing write");
	let release!: () => void;
	const hold = new Promise<void>((resolve) => {
		release = resolve;
	});
	const active = Array.from({ length: 4 }, () => session.runFileIO(request.signal, () => hold));
	const controller = new AbortController();
	const input = { path: "nested/file.txt", content: "new" };
	try {
		const pending = tool.execute({ ...request, input, signal: controller.signal });
		controller.abort();
		await expect(pending).rejects.toThrow(/aborted/);
		expect(await fs.readdir(cwd)).toEqual([]);
	} finally {
		release();
		await Promise.all(active);
	}
	await tool.execute({ ...request, input });
	expect(await fs.readFile(join(cwd, input.path), "utf8")).toBe("new");
});

it("只允许可信会话在受管写能力中提交，诊断不含原文和路径", async () => {
	const { session, file, host } = await setup();
	const bus = channel("tengen.runtime-node.file-write");
	const audit: unknown[] = [];
	const collect = (event: unknown) => audit.push(event);
	bus.subscribe(collect);
	onTestFinished(() => {
		bus.unsubscribe(collect);
	});
	const content = "private bytes";
	await expect(
		session.runWrite({ ...request, sessionId: "forged", path: file, content }, () => fs.writeFile(file, content)),
	).rejects.toMatchObject({ details: { code: "write_permission_denied" } });
	await expect(fs.stat(file)).rejects.toMatchObject({ code: "ENOENT" });
	const op = host.bindOperations(request);
	await op.writeFile(file, content, await op.tryReadFile?.(file));
	expect(await fs.readFile(file, "utf8")).toBe(content);
	const capabilityId = FOUNDATION_FILESYSTEM_CAPABILITIES.WRITE_FILE.id;
	expect(audit).toMatchObject([
		{ decision: "deny", capabilityId },
		{ decision: "allow", capabilityId },
	]);
	for (const value of [file, content, "forged"]) expect(JSON.stringify(audit)).not.toContain(value);
});

it("全访问会话关闭后不能再写入", async () => {
	const { session, file, cwd } = await setup();
	const policy = { getRejectionReason: () => undefined };
	const tool = createNodeFileToolRegistrations({
		cwd,
		readSession: session,
		editPathPolicy: policy,
		writePathPolicy: policy,
	}).find((r) => r.tool.name === "write")?.tool;
	if (!tool) throw new Error("Missing write");
	session.dispose();
	await expect(tool.execute({ ...request, input: { path: file, content: "new" } })).rejects.toThrow();
	expect(await fs.readdir(cwd)).toEqual([]);
});

it("新建发布后清理异常只报告诊断，不丢失变更通知或要求重试", async () => {
	const { cwd, file } = await setup();
	const diagnostics: unknown[] = [];
	const warning = vi.spyOn(console, "warn").mockImplementation((...args) => {
		diagnostics.push(args);
	});
	onTestFinished(() => {
		warning.mockRestore();
		vi.mocked(fs.rm).mockReset();
	});
	vi.mocked(fs.rm).mockRejectedValueOnce(Object.assign(new Error("busy"), { code: "EBUSY" }));
	const events: string[] = [];
	const tool = createWriteTool(cwd, {
		pathPolicy: { getRejectionReason: () => undefined },
		onFileMutated: (event) => {
			events.push(event.operation);
		},
	});
	const result = await tool.execute({ ...request, input: { path: file, content: "done" } });
	expect(result.content[0]).toMatchObject({ text: expect.stringContaining("Successfully wrote") });
	expect(await fs.readFile(file, "utf8")).toBe("done");
	expect(events).toEqual(["added"]);
	expect(diagnostics).toEqual([[expect.stringContaining("cleanup"), { published: true, code: "EBUSY" }]]);
});

it("审批回调返回后，不能使用保留的操作或异步上下文写入", async () => {
	const { file, cwd, session } = await setup();
	const host = createLocalMutationHost(cwd, session, true);
	const prepare = () => host.prepareWrite(file, cwd, request.sessionId, request.signal);
	const first = await prepare();
	const operations = await first.run(async () => host.bindOperations(request));
	await expect(operations.tryReadFile?.(file)).rejects.toMatchObject(conflict);
	const second = await prepare();
	let resolve!: () => void;
	const promise = new Promise<void>((ready) => {
		resolve = ready;
	});
	let late!: Promise<void>;
	await second.run(async () => {
		late = promise.then(async () => {
			const op = host.bindOperations(request);
			await op.writeFile(file, "late", await op.tryReadFile?.(file));
		});
	});
	resolve();
	await expect(late).rejects.toMatchObject(conflict);
	expect(await fs.readdir(cwd)).toEqual([]);
});

it("审批后新建目标的父目录被替换时返回写冲突，不创建文件", async () => {
	const { cwd, session } = await setup();
	const parent = join(cwd, "parent");
	await fs.mkdir(parent);
	const file = join(parent, "new.txt");
	const host = createLocalMutationHost(cwd, session, true);
	const permit = await host.prepareWrite(file, cwd, request.sessionId, request.signal);
	await fs.rename(parent, `${parent}.original`);
	await fs.mkdir(parent);
	await expect(permit.run(async () => host.bindOperations(request).tryReadFile?.(file))).rejects.toMatchObject(
		conflict,
	);
	expect(await fs.readdir(parent)).toEqual([]);
});

it("临时对象被替换时拒绝发布且不删除替换来的文件", async () => {
	const { file, cwd, session } = await setup();
	await fs.writeFile(file, "old");
	const host = createLocalMutationHost(cwd, session, true);
	const prepared = await host.prepareWrite(file, cwd, request.sessionId, request.signal);
	let temporary = "";
	await expect(
		prepared.run(
			async () => {
				const operation = host.bindOperations(request);
				const before = await operation.readFile(file);
				await operation.writeFile(file, "mine", before);
			},
			async () => {
				const temp = (await fs.readdir(cwd)).find((name) => name.endsWith(".tmp"));
				if (temp && !temporary) {
					temporary = join(cwd, temp);
					await fs.rename(temporary, join(cwd, "moved"));
					await fs.writeFile(temporary, "other");
				}
				return true;
			},
		),
	).rejects.toMatchObject(conflict);
	expect(await fs.readFile(temporary, "utf8")).toBe("other");
	expect(await fs.readFile(file, "utf8")).toBe("old");
});
