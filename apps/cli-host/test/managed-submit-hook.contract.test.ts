import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { createDurableLoopback, createDurablePeer, operationDigest } from "@pi-square/runtime-node/durable";
import { expect, it, onTestFinished } from "vitest";
import { managedSubmitHook } from "../src/durable/managed-submit-hook.js";
import { managedTurn } from "../src/durable/managed-turn.js";
import { boundFileDigest, textModel } from "../src/durable/text-binding.js";

it("原物理收据拒绝新挂接重新执行旧 Hook 或恢复私有输出，新消息独立派发", async () => {
	const cwd = await mkdtemp(join(import.meta.dirname, ".submit-"));
	onTestFinished(() => rm(cwd, { recursive: true, force: true }));
	const scope = { family: "family", subject: "isolated", revision: "v1", cwd, agentId: "agent" };
	const binding = {
		scope,
		directory: join(cwd, "sessions"),
		model: textModel("offline", "model", 8192, 512),
		createTargets: [],
		readTargets: [],
		batchDigest: undefined,
		instructionDigest: undefined,
		resolveScope: (id: string) => (id === scope.family ? scope : undefined),
	};
	const digest = operationDigest("approved");
	const prompt = "review";
	const ref = {
		revision: scope.revision,
		messageId: "first",
		name: "review",
		turnId: "pi:turn:1",
		promptDigest: operationDigest(prompt),
	};
	const submission = { turnId: ref.turnId, messageId: ref.messageId, submit: digest, prompt };
	async function connect(epoch: number) {
		const hooks = managedSubmitHook(
			binding,
			{
				family: scope.family,
				name: ref.name,
				baseDir: cwd,
				provision: epoch === 1,
				digest,
				program: 'process.stdin.resume();process.stdin.on("end",()=>console.log("only-live"))',
				rootIdentity: boundFileDigest(cwd, "submit"),
			},
			false,
		);
		const options = { family: scope.family, subject: scope.subject, epoch };
		const [a, b] = createDurableLoopback();
		const controller = createDurablePeer({
			...options,
			role: "control",
			peer: "host",
			transport: a,
			handlers: { "turn.resolve": () => ({ injection: "text", submit: digest }) },
		});
		const control = createDurablePeer({ ...options, role: "host", peer: "control", transport: b });
		await control.connect();
		const slot = hooks.attach(epoch, control, scope)!;
		const [c, d] = createDurableLoopback();
		const host = createDurablePeer({
			...options,
			role: "host",
			peer: "worker",
			transport: c,
			handlers: managedTurn(control, scope.revision, slot).handlers,
		});
		const worker = createDurablePeer({ ...options, role: "worker", peer: "host", transport: d });
		await worker.connect();
		return {
			worker,
			async close() {
				worker.close();
				host.close();
				controller.close();
				control.close();
				await slot.close();
			},
		};
	}
	const first = await connect(1);
	try {
		await expect(first.worker.request("turn.hook", submission)).rejects.toMatchObject({ code: "failed" });
		await first.worker.request("turn.resource", ref);
		await expect(first.worker.request("turn.hook", { ...submission, prompt: "changed" })).rejects.toMatchObject({
			code: "failed",
		});
		expect(await first.worker.request("turn.hook", submission)).toEqual({ contexts: ["only-live"] });
	} finally {
		await first.close();
	}
	const cold = await connect(2);
	try {
		await cold.worker.request("turn.resource", ref);
		await expect(cold.worker.request("turn.hook", submission)).rejects.toMatchObject({ code: "failed" });
		const next = { turnId: "pi:turn:2", messageId: "second" };
		await cold.worker.request("turn.resource", { ...ref, ...next });
		expect(await cold.worker.request("turn.hook", { ...submission, ...next })).toEqual({ contexts: ["only-live"] });
	} finally {
		await cold.close();
	}
}, 15000);
