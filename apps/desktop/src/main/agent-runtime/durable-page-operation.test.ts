import type { DurableContext } from "@pi-square/runtime-node/durable";
import { expect, it, onTestFinished } from "vitest";
import { getDesktopSandboxAuthorizationBroker } from "../conversations/sandbox-authorization-broker.js";
import { bindDurablePageOperation } from "./durable-page-operation.js";

const scope = { family: "f", revision: "r", agentId: "a", subject: "p", cwd: "/project" };
const key = { operationId: "op", taskId: "t", callId: "c", target: "item", digest: "a".repeat(64) };

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { resolve, promise };
}

async function fixture() {
	const signal = new AbortController();
	const connection = new AbortController().signal;
	const ctx: DurableContext = {
		...scope,
		epoch: 1,
		connection,
		signal: connection,
		requestId: "id",
		executionId: "t",
		deadline: Date.now() + 30000,
	};
	const prompt = deferred<AbortSignal>();
	const decision = deferred<"allow_once" | "deny">();
	const resolving = deferred<boolean>();
	const reply = deferred<{ accepted: boolean }>();
	const calls: string[] = [];
	const retire = getDesktopSandboxAuthorizationBroker().setInteractiveHandler(async (_, lifetime) => {
		if (!lifetime) throw new Error("Missing approval lifetime");
		prompt.resolve(lifetime);
		return decision.promise;
	});
	const bridge = bindDurablePageOperation({
		scope,
		signal: signal.signal,
		resolveScope: () => scope,
		authorized: () => true,
		describe: () => ({
			toolName: "render",
			capability: "file.write",
			target: "item",
			resolvedTarget: "/project/item",
			title: "Render",
			message: "Render item",
		}),
		resolveApproval: async (_, allowed) => {
			resolving.resolve(allowed);
			return reply.promise;
		},
		onUnavailable() {},
		async invoke(item) {
			calls.push(item.operationId);
			return { status: "succeeded", output: "done" };
		},
	});
	onTestFinished(() => {
		decision.resolve("deny");
		reply.resolve({ accepted: false });
		bridge.dispose();
		retire();
	});
	expect(
		await bridge.handlers["approval.request"]!(
			{ ...key, approvalId: "q", revision: "r", deadline: ctx.deadline },
			ctx,
		),
	).toEqual({ accepted: true });
	return {
		ctx,
		signal,
		decision,
		resolving,
		reply,
		calls,
		retire,
		handlers: bridge.handlers,
		lifetime: await prompt.promise,
	};
}

it.each([true, false])("页面同意后仍等原 Host 确认，再多次请求只受理一次（确认：%s）", async (accepted) => {
	const { ctx, decision, resolving, reply, calls, retire, handlers } = await fixture();
	decision.resolve("allow_once");
	expect(await resolving.promise).toBe(true);
	const present = handlers["operation.present"]!;
	const unknown = { operationId: "op", status: "unknown" };
	expect(await present({ ...key, taskId: "other" }, ctx)).toEqual(unknown);
	const first = present(key, ctx);
	const duplicate = present(key, ctx);
	expect(calls).toEqual([]);
	reply.resolve({ accepted });
	expect(await first).toEqual(accepted ? { operationId: "op", status: "running" } : unknown);
	expect(await duplicate).toEqual(unknown);
	expect(calls).toEqual(accepted ? ["op"] : []);
	retire();
	expect(await handlers["operation.inspect"]!(key, ctx)).toEqual(unknown);
});

it("原租约撤销即关闭等待中的页面审批，迟到允许不得重新派发", async () => {
	const { signal, lifetime, decision, resolving, reply, handlers, ctx, calls } = await fixture();
	signal.abort();
	expect(lifetime.aborted).toBe(true);
	expect(await resolving.promise).toBe(false);
	decision.resolve("allow_once");
	reply.resolve({ accepted: true });
	expect(await handlers["operation.present"]!(key, ctx)).toEqual({ operationId: "op", status: "unknown" });
	expect(calls).toEqual([]);
});
