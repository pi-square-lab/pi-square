import {
	InitializationRollbackScope,
	RuntimeHost,
	type RuntimeHostSession,
	RuntimeObservationHub,
	type RuntimeObservationHubView,
	type SettingsPatch,
} from "@pi-square/runtime-core";

import type { CliDurableDirectory } from "../../durable/cli-runtime.js";
export const CLI_RUNTIME_HOST_STARTUP_FAILURE = "CLI Runtime startup and cleanup failed";

export interface CliWorkerAssembly {
	readonly observations: RuntimeObservationHubView;
	readonly session: RuntimeHostSession;
	dispose(): Promise<void>;
}

/** 进程组只由外层持有。单次 RPC 或 Print 只释放自己的挂接。 */
export async function createCliSessionAssembly(options: {
	cwd: string;
	sessionId: string;
	sessionPath?: string;
	thinkingLevel?: SettingsPatch["thinkingLevel"];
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
		if (options.thinkingLevel !== undefined) await session.updateSettings({ thinkingLevel: options.thinkingLevel });
		rollback.commit();
		return {
			observations,
			session,
			dispose,
		};
	} catch (error) {
		return rollback.rollback(error, CLI_RUNTIME_HOST_STARTUP_FAILURE);
	}
}
