import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { durableFamilyPath, isDurableFamilyReserved, listDurableSessions, readDurableHistory } from "../src/index.js";
import { acquireFamily } from "../src/storage/lease.js";
import { openQueue, sessionId } from "./queue-fixture.js";

async function fixture() {
	const base = await fs.mkdtemp(join(import.meta.dirname, ".products-"));
	onTestFinished(() => fs.rm(base, { recursive: true, force: true }));
	return base;
}

it.each([".tengen", ".tengen2", "Tengen", "tengen2", ".tengen-dev", ".tengen-debug"])(
	"拒绝 %s 的目录探测、直读和写者预留",
	async (name) => {
		const base = await fixture();
		const old = join(base, name, "sessions");
		const path = durableFamilyPath(old, sessionId);
		await fs.mkdir(dirname(path), { recursive: true });
		await fs.writeFile(join(old, "latest.jsonl"), "old");
		await fs.writeFile(join(dirname(path), "format.json"), '{"format":"tengen.pi-durable/1"}');
		const reads = vi.spyOn(fs, "readFile");
		const scans = vi.spyOn(fs, "readdir");
		const writes = vi.spyOn(fs, "mkdir");
		const opens = vi.spyOn(fs, "open");
		syncBuiltinESMExports();
		try {
			const results = await Promise.allSettled([
				listDurableSessions(old),
				readDurableHistory(old, sessionId, path),
				isDurableFamilyReserved(old, sessionId),
				acquireFamily(old, "new").then((lease) => lease.release()),
			]);
			for (const spy of [reads, scans, writes, opens]) {
				expect(spy.mock.calls.map(([file]) => String(file)).filter((file) => file.startsWith(old))).toEqual([]);
			}
			expect(results.map((row) => row.status)).toEqual(Array(4).fill("rejected"));
		} finally {
			vi.restoreAllMocks();
			syncBuiltinESMExports();
		}
	},
);

it("未标识的非空根不初始化、不读取历史；新根冷重开只认原根和原标记", async () => {
	const base = await fixture();
	const foreign = join(base, "foreign");
	await fs.mkdir(foreign);
	await fs.writeFile(join(foreign, "original.jsonl"), "not a session");
	await expect(listDurableSessions(foreign)).rejects.toThrow(/root/);
	await expect(acquireFamily(foreign, sessionId).then((lease) => lease.release())).rejects.toThrow(/root/);
	expect(await fs.readdir(foreign)).toEqual(["original.jsonl"]);
	const root = join(base, ".pi-square", "sessions");
	const { host, session } = await openQueue(root, {});
	onTestFinished(() => host.close());
	await session.prompt({ text: "new", messageId: "first" });
	const path = session.sessionPath!;
	await host.close();
	const marker = join(root, ".pi-square-root");
	const proof = await fs.readFile(marker);
	await fs.writeFile(join(foreign, ".pi-square-root"), proof);
	await expect(listDurableSessions(foreign)).rejects.toThrow(/root/);
	await fs.rename(marker, `${marker}.saved`);
	await fs.writeFile(marker, proof);
	await expect(readDurableHistory(root, sessionId, path)).rejects.toThrow(/root/);
	await fs.rm(marker);
	await fs.rename(`${marker}.saved`, marker);
	expect(await listDurableSessions(root)).toMatchObject([{ id: sessionId, firstMessage: "new" }]);
	const reopened = await openQueue(root, {}, path);
	onTestFinished(() => reopened.host.close());
	await reopened.session.prompt({ text: "more", messageId: "second" });
	expect(reopened.session.readHistory()).toHaveLength(4);
});
