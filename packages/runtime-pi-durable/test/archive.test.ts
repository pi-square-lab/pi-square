import { spawnSync } from "node:child_process";
import { link, mkdtemp, readdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import {
	archiveDurableFamily,
	durableFamilyPath,
	listDurableSessions,
	readBoundDurableHistory,
	restoreDurableArchive,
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
