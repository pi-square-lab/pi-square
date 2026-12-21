export const photonModule: string;
export const photonWasm: string;
export function createStandaloneEntry(
	entry: "cli" | "agent" | "rpc" | "durable-probe" | "durable-host" | "durable-worker" | "managed-host" | "managed-worker",
	options?: { runtime?: "node" },
): string;
