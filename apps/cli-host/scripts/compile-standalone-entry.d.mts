export const photonModule: string;
export const photonWasm: string;
export function createStandaloneEntry(
	entry: "cli" | "agent" | "rpc" | "durable-probe" | "durable-host" | "durable-worker" | "ledger" | "durable-directory" | "managed-host" | "managed-worker" | "text-host" | "text-worker",
	options?: { runtime?: "node" },
): string;
