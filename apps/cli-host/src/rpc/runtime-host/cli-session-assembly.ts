import {
	InitializationRollbackScope,
	RuntimeHost,
	RuntimeObservationHub,
	type RuntimeObservationHubView,
} from "@pi-square/runtime-core";

import type { CliDurableDirectory } from "../../durable/cli-runtime.js";
import type { CliRpcSessionAdapterOptions } from "../rpc-session-adapter.js";
export const CLI_RUNTIME_HOST_STARTUP_FAILURE = "CLI Runtime startup and cleanup failed";

export interface CliWorkerAssembly {
	readonly worker: true;
	readonly observations: RuntimeObservationHubView;
	readonly sessionHost: CliRpcSessionAdapterOptions["sessionHost"];
	dispose(): Promise<void>;
}

/** 进程组只由外层持有。单次 RPC 或 Print 只释放自己的挂接。 */
export async function createCliSessionAssembly(options: {
	cwd: string;
	sessionId: string;
	sessionPath?: string;
	directory: CliDurableDirectory;
	closeGroup?: () => Promise<void>;
}): Promise<CliWorkerAssembly> {
	const { directory } = options;
	const rollback = new InitializationRollbackScope();
	const observations = new RuntimeObservationHub();
	const dismissHub = rollback.defer({ id: "observation-hub", rollback: () => observations.close() });
	try {
		const host = new RuntimeHost({
			sessionBackend: directory.workerBackend,
			sessionCatalog: directory.catalog,
			// 由 RuntimeHost 在最后一个会话释放之后 flush 和关闭。
			observationPort: observations,
			getDefaultExecutionMode: () => "sandbox",
		});
		dismissHub();
		const dispose = async () => {
			try {
				await host.close();
			} finally {
				await options.closeGroup?.();
			}
		};
		rollback.defer({ id: "runtime-host", rollback: () => host.close() });
		const session = await host.createConversation({
			sessionId: options.sessionId,
			cwd: options.cwd,
			sessionPath: options.sessionPath,
			executionMode: "sandbox",
		});
		const unavailable = async (): Promise<never> => {
			throw new Error("Reopen the CLI host to change Durable sessions");
		};
		rollback.commit();
		return {
			worker: true,
			observations,
			dispose,
			sessionHost: {
				readSession: () => session,
				startActiveSessionOperation: (operation) => operation(session),
				subscribe: (listener) => session.subscribe(listener),
				newSession: unavailable,
				switchSession: unavailable,
				fork: unavailable,
				dispose,
			},
		};
	} catch (error) {
		return rollback.rollback(error, CLI_RUNTIME_HOST_STARTUP_FAILURE);
	}
}

export async function rejectControlledCommand(): Promise<never> {
	throw new Error("Unsupported controlled CLI command");
}
