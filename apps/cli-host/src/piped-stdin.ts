/** Read piped UTF-8 stdin once; interactive terminals produce no value. */
export async function readPipedStdin(): Promise<string | undefined> {
	if (process.stdin.isTTY || process.stdin.readableEnded) return undefined;
	process.stdin.setEncoding("utf8");
	let data = "";
	for await (const chunk of process.stdin) data += chunk;
	return data.trim() || undefined;
}
