import { existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { openCredentialDirectory } from "../src/index.js";

it("凭据根只读不创建、只列产品记录，旧句柄不能访问同名新目录", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-square-credential-"));
	onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	const path = join(root, "credentials");
	expect(openCredentialDirectory(path, false)).toBeUndefined();
	expect(existsSync(path)).toBe(false);
	const first = openCredentialDirectory(path, true)!;
	const name = `${"a".repeat(64)}.pi-square.credential.json`;
	first.write(name, { test: 1 });
	writeFileSync(join(path, "old.credential.json"), "not JSON");
	expect(first.list()).toEqual([name]);
	expect(() => first.read("old.credential.json")).toThrow(/name/);
	expect(() => first.write(`../${name}`, {})).toThrow(/name/);
	expect(openCredentialDirectory(path, false)?.read(name)).toEqual({ test: 1 });
	renameSync(path, join(root, "previous"));
	const second = openCredentialDirectory(path, true)!;
	second.write(name, { test: 2 });
	expect(() => first.list()).toThrow(/Changed/);
	expect(() => first.read(name)).toThrow(/Changed/);
	expect(() => first.remove(name)).toThrow(/Changed/);
	expect(() => first.write(name, {})).toThrow(/Changed/);
	expect(second.read(name)).toEqual({ test: 2 });
});
