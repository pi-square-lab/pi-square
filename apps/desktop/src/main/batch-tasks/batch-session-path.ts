export function isManagedBatchSessionPath(path: string | undefined): boolean {
	return !!path && !path.toLowerCase().endsWith(".jsonl");
}
