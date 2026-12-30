import { spawnSync } from "node:child_process";
import { cp, link, mkdtemp, readdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import {
	archiveDurableFamily,
	durableFamilyPath,
	listDurableSessions,
	prepareDurableDirectory,
	provisionDurableRecovery,
	readBoundDurableHistory,
	restoreDurableArchive,
	restoreDurableRecovery,
} from "../src/index.js";
import { openQueue, sessionId } from "./queue-fixture.js";

async function fixture(branch = false) {
	const directory = await mkdtemp(join(import.meta.dirname, ".archive-"));
	onTestFinished(() => rm(directory, { recursive: true, force: true }));
	const path = durableFamilyPath(directory, sessionId);
	const route = { sessionId: "child", path: join(directory, "child.branch") };
	const forks = branch
		? {
				allocate: () => route,
				resolve: (id: string, target: string) =>
					id === route.sessionId && target === route.path ? { familyId: sessionId, familyPath: path } : undefined,
			}
		: undefined;
	const binding = { cwd: directory, agentId: "queue", revision: "r1", forks };
	const { host, session, calls } = await openQueue(directory, {
		forks,
		inputRequestPreparer: {
			async prepare(request) {
				return {
					action: "continue",
					input: { message: { role: "user", content: request.displayText, timestamp: 1 } },
				};
			},
		},
	});
	onTestFinished(() => host.close());
	const input = {
		text: "seed",
		messageId: "key-1",
		attachments: [{ kind: "file" as const, path: "/fixture/reference" }],
	};
	const receipt = await session.prompt(input);
	expect(receipt.status).toBe("completed");
	if (branch) await host.forkSession(sessionId, session.readDocument().entries[0].id);
	const history = session.readHistory();
	return { directory, path, binding, route, host, history, calls, input, receipt };
}

it("原族移出后只用独立收据及原授权还原父子历史，不产生写者、任务或额外请求", async () => {
	const { directory, path, host, binding, route, history, calls } = await fixture(true);
	await expect(archiveDurableFamily(directory, sessionId, binding)).rejects.toThrow(/writer/);
	await host.close();
	const before = await readFile(path);
	const child = await readBoundDurableHistory(directory, route.sessionId, route.path, binding);
	await expect(archiveDurableFamily(directory, sessionId, { ...binding, forks: undefined })).rejects.toThrow(
		/binding/,
	);
	const receipt = await archiveDurableFamily(directory, sessionId, binding);
	expect(await readFile(path)).toEqual(before);
	expect(await listDurableSessions(directory)).toHaveLength(2);
	await rename(dirname(path), join(directory, "retired"));
	const files = (await readdir(directory)).sort();
	await expect(restoreDurableArchive(directory, sessionId, binding, receipt)).resolves.toEqual([
		{ id: sessionId, history },
		{ id: route.sessionId, history: child },
	]);
	await expect(restoreDurableArchive(directory, sessionId, { ...binding, forks: undefined }, receipt)).rejects.toThrow(
		/binding/,
	);
	expect(await listDurableSessions(directory)).toEqual([]);
	expect((await readdir(directory)).sort()).toEqual(files);
	expect(calls).toHaveLength(1);
});

it("原写者已退出、原族已移走，独立进程通过另存的收据取回附件引用", async () => {
	const { directory, binding, path, host, history } = await fixture();
	await host.close();
	const receipt = await archiveDurableFamily(directory, sessionId, binding);
	await rename(dirname(path), join(directory, "retired"));
	const restored = spawnSync(
		process.execPath,
		[
			"--import",
			"tsx",
			"--input-type=module",
			"-e",
			`
		import { restoreDurableArchive } from "../src/index.ts";
		const { directory, sessionId, binding, receipt } = JSON.parse(process.argv[1]);
		console.log(JSON.stringify(await restoreDurableArchive(directory, sessionId, binding, receipt)));
	`,
			JSON.stringify({ directory, sessionId, binding, receipt }),
		],
		{
			cwd: import.meta.dirname,
			encoding: "utf8",
			timeout: 20000,
			env: {
				SystemRoot: process.env.SystemRoot,
				HOME: directory,
				USERPROFILE: directory,
				TMP: directory,
				TEMP: directory,
			},
		},
	);
	expect(restored.status, restored.stderr).toBe(0);
	expect(JSON.parse(restored.stdout)).toEqual([{ id: sessionId, history: JSON.parse(JSON.stringify(history)) }]);
	expect(await listDurableSessions(directory)).toEqual([]);
}, 30000);

async function independentRoots() {
	const source = await fixture(true);
	await source.host.close();
	const archive = await archiveDurableFamily(source.directory, sessionId, source.binding);
	const parent = await mkdtemp(join(import.meta.dirname, ".recovery-"));
	onTestFinished(() => rm(parent, { recursive: true, force: true }));
	return { ...source, archive, parent, recovery: join(parent, "vault") };
}

it("独立进程在原根完全丢失后只用灾备根和分支授权恢复历史，不探测原根或附件、不接管执行", async () => {
	const { directory, path, route, binding, archive, recovery, parent, history, calls, input } =
		await independentRoots();
	const child = await readBoundDurableHistory(directory, route.sessionId, route.path, binding);
	const receipt = await provisionDurableRecovery(directory, recovery, sessionId, binding, archive);
	expect(receipt.version).toBe(2);
	const files = (await readdir(recovery)).sort();
	expect(files).toHaveLength(2);
	await rename(directory, join(parent, "lost"));
	await expect(readdir(directory)).rejects.toMatchObject({ code: "ENOENT" });
	const restored = spawnSync(
		process.execPath,
		[
			"--import",
			"tsx",
			"--input-type=module",
			"-e",
			`
		import fs from "node:fs/promises";
		import { syncBuiltinESMExports } from "node:module";
		import { restoreDurableRecovery } from "../src/index.ts";
		const { directory, recovery, sessionId, binding, receipt, path, route, attachment } = JSON.parse(process.argv[1]);
		const accesses = [];
		for (const key of ["lstat", "stat", "realpath", "readFile", "readdir", "open", "access"]) {
			const original = fs[key];
			fs[key] = (file, ...args) => {
				if (String(file).startsWith(directory) || file === attachment) accesses.push(key);
				return original(file, ...args);
			};
		}
		syncBuiltinESMExports();
		binding.forks = { resolve: (id, target) => id === route.sessionId && target === route.path
			? { familyId: sessionId, familyPath: path } : undefined };
		const rows = await restoreDurableRecovery(directory, recovery, sessionId, binding, receipt);
		console.log(JSON.stringify({ rows, accesses }));
	`,
			JSON.stringify({
				directory,
				recovery,
				sessionId,
				binding,
				receipt,
				path,
				route,
				attachment: input.attachments[0].path,
			}),
		],
		{
			cwd: import.meta.dirname,
			encoding: "utf8",
			timeout: 20000,
			env: { SystemRoot: process.env.SystemRoot, HOME: parent, USERPROFILE: parent, TMP: parent, TEMP: parent },
		},
	);
	expect(restored.status, restored.stderr).toBe(0);
	expect(JSON.parse(restored.stdout)).toEqual({
		rows: JSON.parse(
			JSON.stringify([
				{ id: sessionId, history },
				{ id: route.sessionId, history: child },
			]),
		),
		accesses: [],
	});
	await expect(readdir(directory)).rejects.toMatchObject({ code: "ENOENT" });
	await expect(prepareDurableDirectory(recovery, true)).rejects.toThrow();
	await expect(listDurableSessions(recovery)).rejects.toThrow();
	expect((await readdir(recovery)).sort()).toEqual(files);
	expect(calls).toHaveLength(1);
}, 30000);

it("预置必须验证原 v1 收据、全部分支及独立空根，不能认领副本或覆盖其他根", async () => {
	const { directory, binding, archive, recovery, parent, route } = await independentRoots();
	const provision = (target: string) => provisionDurableRecovery(directory, target, sessionId, binding, archive);
	for (const target of [directory, join(directory, "nested"), `${parent}/vault/../other`, join(parent, ".tengen")])
		await expect(provision(target)).rejects.toThrow();
	await expect(
		provisionDurableRecovery(directory, recovery, sessionId, { ...binding, forks: undefined }, archive),
	).rejects.toThrow(/binding/);
	await expect(
		provisionDurableRecovery(directory, recovery, sessionId, binding, { ...archive, digest: "0".repeat(64) }),
	).rejects.toThrow(/receipt/);
	await writeFile(route.path, "occupied", { flag: "wx" });
	await expect(provision(recovery)).rejects.toThrow(/fork path/);
	await unlink(route.path);
	expect(await readdir(parent)).toEqual([]);
	await prepareDurableDirectory(recovery, true);
	await expect(provision(recovery)).rejects.toThrow();
	expect(await readdir(recovery)).toEqual([".pi-square-root"]);
	await rename(directory, join(parent, "retired"));
	await expect(provision(join(parent, "new"))).rejects.toThrow();
});

it("灾备收据与原根收据不能互用，错授权、错根、旁挂、替换和损坏均拒绝，不改动映像", async () => {
	const { directory, binding, archive, recovery, parent } = await independentRoots();
	const receipt = await provisionDurableRecovery(directory, recovery, sessionId, binding, archive);
	const read = (record: unknown) => restoreDurableRecovery(directory, recovery, sessionId, binding, record);
	await expect(restoreDurableArchive(directory, sessionId, binding, receipt)).rejects.toThrow(/receipt/);
	await expect(provisionDurableRecovery(directory, recovery, sessionId, binding, receipt)).rejects.toThrow(/receipt/);
	for (const record of [
		archive,
		undefined,
		{ ...receipt, id: "../outside" },
		{ ...receipt, contextDelivery: true },
		{ ...receipt, digest: "0".repeat(64) },
	])
		await expect(read(record)).rejects.toThrow();
	for (const changed of [{ revision: "different" }, { agentId: "other" }, { cwd: recovery }, { forks: undefined }])
		await expect(
			restoreDurableRecovery(directory, recovery, sessionId, { ...binding, ...changed }, receipt),
		).rejects.toThrow();
	for (const options of [{ maxBytes: 1 }, { signal: AbortSignal.abort() }])
		await expect(restoreDurableRecovery(directory, recovery, sessionId, binding, receipt, options)).rejects.toThrow();
	await expect(restoreDurableRecovery(directory, recovery, "other", binding, receipt)).rejects.toThrow();
	await expect(restoreDurableRecovery(join(parent, "other"), recovery, sessionId, binding, receipt)).rejects.toThrow();
	const clone = join(parent, "clone");
	await cp(recovery, clone, { recursive: true });
	await expect(restoreDurableRecovery(directory, clone, sessionId, binding, receipt)).rejects.toThrow();
	const image = join(recovery, (await readdir(recovery)).find((name) => name.endsWith(receipt.id))!);
	const bytes = await readFile(image);
	await writeFile(`${image}-wal`, "", { flag: "wx" });
	await expect(read(receipt)).rejects.toThrow(/sidecar/);
	await unlink(`${image}-wal`);
	await link(image, `${image}.alias`);
	await expect(read(receipt)).rejects.toThrow(/alias/);
	await unlink(`${image}.alias`);
	expect(await read(receipt)).toHaveLength(2);
	expect(await readFile(image)).toEqual(bytes);
	await writeFile(image, Buffer.alloc(bytes.length));
	await expect(read(receipt)).rejects.toThrow(/receipt/);
	await rename(image, `${image}.old`);
	await writeFile(image, bytes, { flag: "wx" });
	await expect(read(receipt)).rejects.toThrow(/receipt/);
	expect((await readdir(recovery)).sort()).toEqual(
		[basename(image), `${basename(image)}.old`, ".pi-square-root"].sort(),
	);
});

it("取消、超额、错修订、错族、假收据、旁挂和别名均不交付；原会话重开仍按原键去重", async () => {
	const { directory, path, host, binding, input, receipt } = await fixture();
	await host.close();
	const wrong = { ...binding, revision: "other" };
	const denied = archiveDurableFamily(directory, sessionId, wrong);
	wrong.revision = binding.revision;
	await expect(denied).rejects.toThrow(/binding/);
	const options = [{ maxBytes: 1 }, { signal: AbortSignal.abort() }];
	for (const option of options)
		await expect(archiveDurableFamily(directory, sessionId, binding, option)).rejects.toThrow();
	expect(await readdir(directory)).toHaveLength(2);
	const record = await archiveDurableFamily(directory, sessionId, binding);
	const read = () => restoreDurableArchive(directory, sessionId, binding, record);
	for (const option of options)
		await expect(restoreDurableArchive(directory, sessionId, binding, record, option)).rejects.toThrow();
	await expect(restoreDurableArchive(directory, "other", binding, record)).rejects.toThrow();
	await expect(
		restoreDurableArchive(directory, sessionId, { ...binding, revision: "other" }, record),
	).rejects.toThrow();
	for (const changed of [
		{ version: 2 },
		{ id: "../outside" },
		{ digest: "0".repeat(64) },
		{ contextDelivery: true },
	]) {
		await expect(restoreDurableArchive(directory, sessionId, binding, { ...record, ...changed })).rejects.toThrow();
	}
	const archive = join(directory, (await readdir(directory)).find((name) => name.endsWith(record.id))!);
	const bytes = await readFile(archive);
	await writeFile(`${archive}-wal`, "", { flag: "wx" });
	await expect(read()).rejects.toThrow();
	await unlink(`${archive}-wal`);
	await link(archive, `${archive}.alias`);
	await expect(read()).rejects.toThrow();
	await unlink(`${archive}.alias`);
	expect(await read()).toHaveLength(1);
	await writeFile(archive, Buffer.alloc(bytes.length));
	await expect(read()).rejects.toThrow(/archive/i);
	await rename(archive, `${archive}.old`);
	await writeFile(archive, bytes, { flag: "wx" });
	await expect(read()).rejects.toThrow(/archive/i);
	expect((await readdir(directory)).sort()).toEqual(
		[basename(dirname(path)), ".pi-square-root", basename(archive), `${basename(archive)}.old`].sort(),
	);
	const reopened = await openQueue(directory, {}, path);
	onTestFinished(() => reopened.host.close());
	expect(await reopened.session.prompt(input)).toEqual(receipt);
	expect(reopened.calls).toEqual([]);
});
