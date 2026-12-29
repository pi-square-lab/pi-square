import { join } from "node:path";
import { createAssistantMessage, createAssistantMessageEventStream } from "@pi-square/ai";
import {
	createOperationHost,
	hostModelHandlers,
	type OperationIdentity,
	operationDigest,
	serveDurableHost,
} from "@pi-square/runtime-node/durable";
import { answer, childScope, input, model, receipt, target } from "./scope.js";

export function run() {
	const scope = childScope("host");
	const directory = join(scope.cwd, "host");
	let active = 0;
	let issued: OperationIdentity | undefined;
	let requests = 0;
	function bind(epoch: number, provision: boolean) {
		return createOperationHost({
			directory,
			provision,
			family: scope.family,
			subject: scope.subject,
			epoch,
			currentEpoch: () => active,
			authorize: (key, action) =>
				(action !== "start" || epoch === 1) &&
				key.target === target &&
				key.callId === "probe-call" &&
				key.digest === operationDigest({}),
			async execute(key) {
				if (issued || epoch !== 1) throw new Error("Unexpected probe replay");
				issued = key;
				return receipt;
			},
		});
	}
	serveDurableHost(scope, {
		attach(epoch, _control, worker) {
			active = epoch;
			const store = bind(epoch, epoch === 1);
			return {
				close: store.close,
				handlers: {
					"operation.start": ({ input, ...key }) => store.start(key, input),
					"operation.get": (key, context) => store.get(key, context.signal),
					"operation.cancel": (key, context) => store.cancel(key, context.signal),
					...hostModelHandlers(worker, {
						model,
						authorized: () => active === epoch && epoch === 1,
						resolveCredential: async () => scope.subject,
						stream(_model, context) {
							if (++requests > 2) throw new Error("Unexpected offline model replay");
							const last = context.messages.at(-1);
							const stream = createAssistantMessageEventStream();
							const message = createAssistantMessage({
								api: model.api,
								provider: model.provider,
								model: model.id,
							});
							if (requests === 1 && last?.role === "user" && JSON.stringify(last.content).includes(input.text)) {
								message.stopReason = "toolUse";
								message.content.push({ type: "toolCall", name: "probe", id: "probe-call", arguments: {} });
							} else if (
								last?.role === "toolResult" &&
								!last.isError &&
								last.toolCallId === "probe-call" &&
								last.content[0]?.type === "text" &&
								last.content[0].text === receipt
							) {
								message.stopReason = "stop";
								message.content.push({ type: "text", text: answer });
							} else throw new Error("Unexpected offline model input");
							stream.push({ type: "done", reason: message.stopReason, message });
							return stream;
						},
					}),
				},
			};
		},
		async dispose() {
			if (!issued || requests !== 2) throw new Error("Incomplete offline flow");
			const store = bind(active, false);
			try {
				const result = await store.get(issued);
				if (result.status !== "succeeded" || result.output !== receipt) throw new Error("Missing terminal receipt");
			} finally {
				store.close();
			}
		},
	});
}
