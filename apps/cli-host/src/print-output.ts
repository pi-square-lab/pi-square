import type { CodingAgentPrintOutputPort } from "@pi-square/coding-agent/bootstrap";

/** Node process transport for the platform-neutral Print mode. */
export const nodePrintOutput: CodingAgentPrintOutputPort = {
	writeLine: (value) => process.stdout.write(`${value}\n`),
	writeErrorLine: (value) => console.error(value),
	flush: () =>
		new Promise<void>((resolve, reject) => {
			process.stdout.write("", (error) => {
				if (error) reject(error);
				else resolve();
			});
		}),
	exit: (code) => process.exit(code),
};
