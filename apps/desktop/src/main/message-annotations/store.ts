import { readFile, rm } from "node:fs/promises";
import { atomicWriteJSONAsync } from "@pi-square/toolkit/atomic-write";
import { z } from "zod";
import { annotationSchema } from "../../shared/message-annotations.js";
import { assertSessionMetadataPath, inspectSessionPath } from "../conversations/session-directory-protection.js";

const documentSchema = z.object({
	schemaVersion: z.literal(1),
	annotations: z.array(annotationSchema.extend({ context: z.string(), requestKey: z.uuid().optional() })),
});
export type StoredAnnotation = z.infer<typeof documentSchema>["annotations"][number];
export function annotationFile(sessionPath: string) {
	assertSessionMetadataPath(sessionPath);
	return `${sessionPath}.annotations.json`;
}

/** Only host-resolved session paths reach this store. Atomic, serialized updates preserve sibling notes. */
export class AnnotationStore {
	private tail: Promise<unknown> = Promise.resolve();

	async read(sessionPath: string): Promise<StoredAnnotation[]> {
		await this.tail.catch(() => undefined);
		return this.readFile(sessionPath);
	}

	private async readFile(sessionPath: string): Promise<StoredAnnotation[]> {
		const file = annotationFile(sessionPath);
		const status = await inspectSessionPath(file, "file");
		if (status === "missing") return [];
		if (status === "unsafe") throw new Error("Unverified annotation file");
		return documentSchema.parse(JSON.parse(await readFile(file, "utf8"))).annotations;
	}

	put(sessionPath: string, annotation: StoredAnnotation, familyPath = sessionPath, check?: () => void): Promise<void> {
		const snapshot = structuredClone(annotation);
		const operation = this.tail
			.catch(() => undefined)
			.then(async () => {
				// 分支是逻辑路由，不能创建占位文件，也不能拿分支路径探测主库。
				check?.();
				if (typeof (await inspectSessionPath(familyPath, "file")) === "string")
					throw new Error("Missing annotation family");
				const notes = await this.readFile(sessionPath);
				const next = notes.filter((note) => note.id !== snapshot.id);
				next.push(snapshot);
				check?.();
				await atomicWriteJSONAsync(annotationFile(sessionPath), { schemaVersion: 1, annotations: next });
			});
		this.tail = operation;
		return operation;
	}

	remove(sessionPath: string): Promise<void> {
		const operation = this.tail.catch(() => undefined).then(() => rm(annotationFile(sessionPath), { force: true }));
		this.tail = operation;
		return operation;
	}
}
