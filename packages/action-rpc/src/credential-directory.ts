import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { checkStorageFile, readStorageJson, storageRoot, writeStorageJson } from "./storage-ownership.js";

const recordName = /^(?:[a-f0-9]{64}|im|webhook)\.pi-square\.credential\.json$/;

/** 用户根登记不等于凭据目录登记；只暴露绑定的记录操作，不开放任意 JSON 路径。 */
export function openCredentialDirectory(directory: string, initialize: boolean) {
	const owner = initialize
		? storageRoot(directory, "credentials", "initialize")
		: storageRoot(directory, "credentials", "optional");
	if (!owner) return;
	function check() {
		if (storageRoot(directory, "credentials", "open").id !== owner?.id)
			throw new Error("Changed credential directory");
	}
	function path(name: string) {
		if (!recordName.test(name)) throw new Error("Invalid credential record name");
		check();
		return join(directory, name);
	}
	return {
		id: owner.id,
		list() {
			check();
			return readdirSync(directory)
				.filter((name) => recordName.test(name))
				.sort();
		},
		read(name: string) {
			const value = readStorageJson(path(name));
			check();
			return value;
		},
		write(name: string, value: Record<string, unknown>) {
			path(name);
			writeStorageJson(owner, name, value);
		},
		remove(name: string) {
			const file = path(name);
			if (checkStorageFile(file)) rmSync(file);
		},
	};
}
