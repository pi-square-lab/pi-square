import { expect, it, onTestFinished } from "vitest";
import { createDurableLoopback, createDurablePeer, type DurableHandlers, type DurableReply } from "../durable.js";
import { trusted } from "./fixture.js";

const identity = { questionId: "q1" };
const first = {
	header: "区域",
	question: "部署在哪？",
	multiSelect: false,
	options: [
		{ label: "本地", description: "不联网", badges: ["推荐"] },
		{ label: "云端", description: "" },
	],
};
const second = {
	header: "通知",
	question: "通知谁？",
	multiSelect: true,
	options: [
		{ label: "产品", description: "" },
		{ label: "测试", description: "" },
	],
};
const request = {
	...identity,
	turnId: "pi:turn:1",
	revision: "v1",
	modelKey: "local/offline",
	questions: [first, second],
};
const single = { question: first.question, answers: ["隔离环境"] };
const multi = { question: second.question, answers: ["测试", "产品", "维护者"] };
const response = { cancelled: false, answers: [single, multi] };
const cancelled = { cancelled: true, answers: [] };

async function connect(present: NonNullable<DurableHandlers["question.present"]>) {
	const [a, b] = createDurableLoopback();
	const [c, d] = createDurableLoopback();
	const control = createDurablePeer({
		...trusted,
		role: "control",
		peer: "host",
		transport: a,
		handlers: {
			"question.present": present,
			"question.dismiss": ({ questionId }) => ({ accepted: questionId === identity.questionId }),
		},
	});
	const host = createDurablePeer({ ...trusted, role: "host", peer: "control", transport: b });
	const service = createDurablePeer({
		...trusted,
		role: "host",
		peer: "worker",
		transport: c,
		handlers: {
			"question.ask": (params) => host.request("question.present", params),
			"question.cancel": (params) => host.request("question.dismiss", params),
		},
	});
	const worker = createDurablePeer({ ...trusted, role: "worker", peer: "host", transport: d });
	onTestFinished(() => {
		control.close();
		service.close();
	});
	await Promise.all([host.connect(), worker.connect()]);
	return { control, host, worker };
}

it("按原题顺序交付选择和其他答案，不缓存应答，排空时只准撤回", async () => {
	const presented: unknown[] = [];
	const { control, host, worker } = await connect((params) => {
		presented.push(params);
		return presented.length === 1 ? response : cancelled;
	});
	await expect(worker.request("question.present", request)).rejects.toMatchObject({ code: "forbidden" });
	await expect(host.request("question.ask", request)).rejects.toMatchObject({ code: "forbidden" });
	await expect(worker.request("question.dismiss", identity)).rejects.toMatchObject({ code: "forbidden" });
	await expect(host.request("question.cancel", identity)).rejects.toMatchObject({ code: "forbidden" });
	const key = { requestId: "cached" };
	await expect(worker.request("question.ask", request, key)).rejects.toMatchObject({ code: "invalid" });
	await expect(host.request("question.present", request, key)).rejects.toMatchObject({ code: "invalid" });
	await expect(worker.request("question.cancel", identity, key)).rejects.toMatchObject({ code: "invalid" });
	await expect(host.request("question.dismiss", identity, key)).rejects.toMatchObject({ code: "invalid" });
	expect(await worker.request("question.ask", request)).toEqual(response);
	expect(await worker.request("question.ask", request)).toEqual(cancelled);
	expect(presented).toEqual([request, request]);
	await control.request("drain", {});
	await expect(host.request("question.present", request)).rejects.toMatchObject({ code: "not_ready" });
	await expect(worker.request("question.cancel", request)).rejects.toMatchObject({ code: "invalid" });
	expect(await worker.request("question.cancel", identity)).toEqual({ accepted: true });
	expect(await worker.request("question.cancel", { questionId: "other" })).toEqual({ accepted: false });
});

it("拒绝空白题目、重复选项、无效题量和额外字段，超帧请求不分片", async () => {
	const presented: unknown[] = [];
	const { worker } = await connect((params) => {
		presented.push(params);
		return cancelled;
	});
	const [local, cloud] = first.options;
	for (const extra of [
		{ turnId: "bad" },
		{ questionId: "" },
		{ sessionId: "other" },
		{ questions: [] },
		{ questions: Array.from({ length: 5 }, () => first) },
		...[
			{ question: "\n " },
			{ question: "界".repeat(45000) },
			{ options: [local] },
			{ options: [local, cloud, ...second.options, { label: "其他", description: "" }] },
			{ options: [local, { ...cloud, label: " \t" }] },
			{ options: [local, { ...cloud, label: ` ${local.label} ` }] },
			{ options: [local, { ...cloud, approved: true }] },
		].map((item) => ({ questions: [{ ...first, ...item }] })),
	])
		await expect(worker.request("question.ask", { ...request, ...extra })).rejects.toMatchObject({ code: "invalid" });
	expect(presented).toEqual([]);
	const maximum = Array.from({ length: 4 }, (_, index) => ({
		...first,
		question: `第${index + 1}题`,
		options: [...first.options, ...second.options],
	}));
	expect(await worker.request("question.ask", { ...request, questions: maximum })).toEqual(cancelled);
	expect(presented).toEqual([{ ...request, questions: maximum }]);
});

it("逐题匹配应答，单选恰好一项，多选至多附加一条自由文本，取消不得夹带答案", async () => {
	let result: DurableReply<"question.present"> = response;
	const { host } = await connect(() => result);
	for (const answers of [
		[],
		[single],
		[multi, single],
		[single, { ...multi, question: "另一题" }],
		[{ ...single, answers: ["本地", "云端"] }, multi],
		...[[], [" "], ["测试", "测试"], ["其他甲", "其他乙"], ["其他甲", "测试"]].map((answers) => [
			single,
			{ ...multi, answers },
		]),
	]) {
		result = { cancelled: false, answers };
		await expect(host.request("question.present", request)).rejects.toMatchObject({ code: "invalid" });
	}
	result = { ...response, cancelled: true };
	await expect(host.request("question.present", request)).rejects.toMatchObject({ code: "invalid" });
	result = {
		cancelled: false,
		answers: [
			{ ...single, answers: ["本地"] },
			{ ...multi, answers: ["仅我"] },
		],
	};
	expect(await host.request("question.present", request)).toEqual(result);
});

it("超出单帧的应答连同信封被拒绝，后续提问仍可用", async () => {
	const answer = { ...single, answers: [""] };
	const result = { cancelled: false, answers: [answer] };
	answer.answers[0] = "a".repeat(128 * 1024 - Buffer.byteLength(JSON.stringify(result)));
	const { host } = await connect(() => result);
	const prompt = { ...request, questions: [first] };
	await expect(host.request("question.present", prompt)).rejects.toMatchObject({ code: "invalid" });
	answer.answers[0] = "本地";
	expect(await host.request("question.present", prompt)).toEqual(result);
});

it("断开原连接会撤销提问，不接受迟到的答案", async () => {
	let present!: (signal: AbortSignal) => void;
	let answer!: (result: typeof response) => void;
	const shown = new Promise<AbortSignal>((resolve) => {
		present = resolve;
	});
	const answered = new Promise<typeof response>((resolve) => {
		answer = resolve;
	});
	const { host } = await connect((_, context) => {
		present(context.signal);
		return answered;
	});
	const pending = host.request("question.present", request);
	const signal = await shown;
	host.close();
	answer(response);
	await expect(pending).rejects.toMatchObject({ code: "disconnected" });
	expect(signal.aborted).toBe(true);
});
