import { expect, it, onTestFinished } from "vitest";
import { dto } from "../durable-session/wire.js";
import { trusted } from "./fixture.js";
import { createDurablePeer } from "./peer.js";
import { createDurableLoopback, decodeEnvelope, decodeWire, encode, parseDurableJson } from "./transport.js";

const request = {
	version: 1,
	epoch: 2,
	family: "family",
	type: "request",
	requestId: "request",
	exchange: "exchange",
	executionId: "execution",
	deadline: 1,
	method: "model.request",
};

function nested(depth: number) {
	return `${"[".repeat(depth)}1${"]".repeat(depth)}`;
}

it("单帧、重组信封和模型分页对嵌套深度、溢出数和保留键使用相同限制", () => {
	const frame = (context: string) => `${JSON.stringify(request).slice(0, -1)},"params":{"context":${context}}}`;
	for (const read of [decodeWire, decodeEnvelope]) {
		expect(read(frame(nested(30)))).toEqual(JSON.parse(frame(nested(30))));
		for (const value of [nested(31), "[1e500]", '{"nested":{"__proto__":null}}']) {
			expect(() => read(frame(value))).toThrow();
			expect(() => parseDurableJson(value, 2)).toThrow();
		}
	}
	expect(parseDurableJson(nested(30), 2)).toEqual(JSON.parse(nested(30)));
	expect(() => dto(JSON.parse('{"__proto__":1}'))).toThrow();
});

it("出站仍拒绝访问器、稀疏数组和非有限数，不在校验中执行 getter", () => {
	let accessed = false;
	const source = Object.defineProperty({}, "body", {
		enumerable: true,
		get() {
			accessed = true;
			return "body";
		},
	});
	for (const value of [source, Array(2), { value: Infinity }, { nested: [NaN] }])
		expect(() => encode(value)).toThrow();
	expect(accessed).toBe(false);
});

it("长历史在调用时固定，原键重提不重复执行，发送失败退休连接", async () => {
	const [a, b] = createDurableLoopback();
	const seen: unknown[] = [];
	const host = createDurablePeer({
		...trusted,
		transport: a,
		role: "host",
		peer: "worker",
		handlers: {
			"model.request": (data) => {
				seen.push(data);
				return { accepted: true };
			},
		},
	});
	const worker = createDurablePeer({ ...trusted, transport: b, role: "worker", peer: "host" });
	onTestFinished(() => host.close());
	await worker.connect();
	const messages = Array.from({ length: 600 }, (_, i) => ({ role: "user", content: `提问-${i}` }));
	const original = { key: "local/one", context: { messages } };
	const snapshot = structuredClone(original);
	const id = { requestId: "one" };
	const first = worker.request("model.request", original, id);
	messages[0].content = "changed";
	await expect(first).resolves.toEqual({ accepted: true });
	await expect(worker.request("model.request", original, id)).rejects.toMatchObject({ code: "conflict" });
	expect(seen).toEqual([snapshot]);
	b.send = () => {
		throw new Error("disconnected");
	};
	await expect(worker.request("model.request", original)).rejects.toMatchObject({ code: "disconnected" });
	expect(worker.signal.aborted).toBe(true);
	expect(seen).toEqual([snapshot]);
});
