import { type ConversationDocument, createEmptyConversationDocument } from "@tengen/runtime-core";
import { expect, it, onTestFinished } from "vitest";
import { createDurableLoopback, createDurablePeer, type DurableHandlers } from "../durable-protocol/index.js";
import { remotePorts } from "./control.js";
import { workerPorts } from "./worker.js";

const scope = { family: "s", subject: "control", epoch: 1, revision: "r", cwd: "cwd", agentId: "a" };
const request = { sessionId: "s", cwd: "cwd", executionMode: "sandbox" as const, getSessionId: () => "s" };
const row = {
	id: "s",
	familyId: "s",
	path: "file",
	familyPath: "file",
	cwd: "cwd",
	modifiedAt: 1,
	firstMessage: "start",
};
const empty = createEmptyConversationDocument({ sessionId: "s", createdAt: 1 });

function message(index: number, content = `正文 ${index}`) {
	return {
		type: "message" as const,
		id: `entry-${index}`,
		parentId: index === 0 ? null : `entry-${index - 1}`,
		timestamp: new Date(index).toISOString(),
		message: { role: "user", timestamp: index, content },
	};
}

async function connect(handlers: DurableHandlers) {
	const [a, b] = createDurableLoopback();
	const control = createDurablePeer({
		...scope,
		role: "control",
		peer: "worker",
		transport: a,
		onEvent: (event) => ports.onEvent(event),
		onGap: () => ports.onGap(),
	});
	const ports = remotePorts(scope, control, () => true, true);
	const worker = createDurablePeer({ ...scope, role: "worker", peer: "control", transport: b, handlers });
	onTestFinished(() => {
		control.close();
		worker.close();
	});
	await control.connect();
	return { ports, control, session: await ports.backend.createAssembly(request) };
}

// 使用最小回环会话提供其余端口，实际历史经 workerPorts 生成快照并按协议分片到控制端。
async function fixture(rejectFirstRelease = false, initial = Array.from({ length: 5000 }, (_, i) => message(i))) {
	const source = await connect({
		open: () => ({ sessionId: "s", position: 0 }),
		observe: () => ({ mode: "snapshot", position: 0, snapshot: { sessionId: "s", edges: [] } }),
		"session.view"() {
			const data = JSON.stringify({
				path: row.path,
				document: empty,
				state: { messageCount: 0 },
				busy: false,
				queue: { entries: [], paused: false },
			});
			return { data, total: data.length, revision: 1 };
		},
		control: () => ({ accepted: true }),
		"session.release": () => ({ accepted: true }),
	});
	let reads = 0;
	const entries = new Proxy(initial, {
		get(target, key, receiver) {
			if (typeof key === "string" && /^\d+$/.test(key)) reads++;
			return Reflect.get(target, key, receiver);
		},
	});
	let document: ConversationDocument = { ...empty, entries, activeLeafId: entries.at(-1)!.id };
	let busy = false;
	const backend = {
		async createAssembly() {
			return {
				...source.session,
				familyRows: () => [row],
				conversationView: { readDocument: () => document },
				executionController: { ...source.session.executionController, isBusy: () => busy },
				historyController: {
					...source.session.historyController,
					async setName(name: string) {
						document = { ...document, name, revision: document.revision + 1 };
					},
				},
			};
		},
	};
	const { handlers, release } = workerPorts(scope, backend, () => true);
	const linked = await connect({
		...handlers,
		async "session.release"() {
			if (rejectFirstRelease) {
				rejectFirstRelease = false;
				return { accepted: false };
			}
			await release();
			return { accepted: true };
		},
	});
	onTestFinished(release);
	reads = 0;
	return {
		...linked,
		reads: () => reads,
		refresh: async () => {
			busy = !busy;
			await linked.session.corePorts.turnControl.abort();
		},
		update(next: ConversationDocument["entries"], activeLeafId = next.at(-1)!.id) {
			document = { ...document, entries: next, activeLeafId, revision: document.revision + 1 };
		},
		entries,
	};
}

it("大历史冷开分段保留超帧正文和顺序，追加时只替换尾部", async () => {
	const text = "A🌊".repeat(128 * 1024);
	const original = Array.from({ length: 46 }, (_, i) => message(i, `${i}:${text}`));
	const { session, ports, refresh, update } = await fixture(false, original);
	const view = session.conversationView!.readDocument();
	expect(view.entries).toEqual(original);
	update([...original, message(46, "追加")]);
	await refresh();
	expect(session.conversationView!.readDocument().entries[0] === view.entries[0]).toBe(true);
	expect(ports.activeFamily()!.read("s", 2)).toMatchObject([
		{ message: { content: `45:${text}` } },
		{ message: { content: "追加" } },
	]);
	expect(session.historyReader.readHistory()).toHaveLength(47);
}, 30000);

it.each(["revision", "start", "count", "missing", "short"])("跨段 %s 不一致不能交付部分历史", async (fault) => {
	const header = {
		path: "file",
		document: empty,
		state: { messageCount: 2 },
		busy: false,
		queue: { entries: [], paused: false },
	};
	let released = false;
	await expect(
		connect({
			open: () => ({ sessionId: "s", position: 0 }),
			observe: () => ({ mode: "snapshot", position: 0, snapshot: { sessionId: "s", edges: [] } }),
			"session.view"({ start }) {
				const data = JSON.stringify(!start ? [header, [message(0)]] : fault === "short" ? [] : [message(1)]);
				return {
					data,
					total: data.length,
					revision: start && fault === "revision" ? 2 : 1,
					...(start && fault === "missing"
						? {}
						: {
								segment: {
									start: start && fault !== "start" ? start : 0,
									end: start ? 2 : 1,
									count: start && fault === "count" ? 3 : 2,
								},
							}),
				};
			},
			"session.release"() {
				released = true;
				return { accepted: true };
			},
		}),
	).rejects.toThrow(/Worker/);
	expect(released).toBe(true);
});

it("五千条历史未变时反复更新执行状态和读取尾页，不再扫描或复制原前缀", async () => {
	const { session, ports, reads, refresh } = await fixture();
	const original = session.conversationView!.readDocument();
	const full = session.historyReader.readHistory();
	expect(full).toHaveLength(5000);
	const tail = () => ports.activeFamily()!.read("s", 40);
	expect(tail()).toEqual(full.slice(-40));
	let headReads = 0;
	const first = original.entries[0];
	const id = first.id;
	Object.defineProperty(first, "id", {
		get: () => {
			headReads++;
			return id;
		},
	});
	const arrays = new Set([original.entries]);
	for (let i = 0; i < 10; i++) {
		await refresh();
		expect(session.executionController.isBusy()).toBe(i % 2 === 0);
		expect(tail()).toEqual(full.slice(-40));
		arrays.add(session.conversationView!.readDocument().entries);
	}
	expect({ workerReads: reads(), headReads, arrays: arrays.size }).toEqual({
		workerReads: 0,
		headReads: 0,
		arrays: 1,
	});
});

it("改名与切换活动叶不复用旧元数据，追加和替换前缀后完整历史及尾页一致", async () => {
	const { session, ports, update, entries, refresh } = await fixture();
	const read = () => session.conversationView!.readDocument();
	const original = read();
	await session.historyController.setName("新标题");
	expect(read().name).toBe("新标题");
	expect(original.name).toBeUndefined();
	expect(read().entries === original.entries).toBe(true);
	const next = [...entries, message(entries.length)];
	update(next);
	await refresh();
	expect(original.entries).toHaveLength(5000);
	expect(read().entries).toHaveLength(5001);
	expect(ports.activeFamily()!.read("s", 1)).toMatchObject([{ message: { content: "正文 5000" } }]);
	update(next, "entry-10");
	await refresh();
	expect(session.historyReader.readHistory()).toHaveLength(11);
	expect(ports.activeFamily()!.read("s", 1)).toMatchObject([{ message: { content: "正文 10" } }]);
	update([message(0, "替换"), ...next.slice(1)]);
	await refresh();
	const full = session.historyReader.readHistory();
	expect(full[0]).toMatchObject({ message: { content: "替换" } });
	expect(ports.activeFamily()!.read("s", 40)).toEqual(full.slice(-40));
});

it("交锁失败不能抹掉归属或恢复正文访问，原句柄重试成功后释放目录", async () => {
	const { session, ports } = await fixture(true);
	const pending = session.lifecycle.dispose();
	expect(() => session.conversationView!.readDocument()).toThrow();
	expect(ports.activeFamily()?.rows).toEqual([{ ...row, firstMessage: "" }]);
	await expect(pending).rejects.toThrow("Worker release rejected");
	expect(() => ports.activeFamily()!.read("s", 1)).toThrow();
	expect(ports.activeFamily()?.rows).toEqual([{ ...row, firstMessage: "" }]);
	await session.lifecycle.dispose();
	expect(ports.activeFamily()).toBeUndefined();
});

it("撤权后旧句柄不可读，目录只保留未交锁的归属信息", async () => {
	const { session, ports, control } = await fixture();
	const live = ports.activeFamily()!;
	expect(live.rows[0].firstMessage).toBe("start");
	control.close();
	expect(() => live.read("s", 1)).toThrow();
	expect(() => session.historyReader.readHistory()).toThrow();
	expect(ports.activeFamily()?.rows).toEqual([{ ...row, firstMessage: "" }]);
	await session.lifecycle.dispose();
	expect(ports.activeFamily()?.rows).toEqual([{ ...row, firstMessage: "" }]);
});
