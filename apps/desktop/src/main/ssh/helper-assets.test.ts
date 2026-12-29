import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { resolveSshHelperBinary } from "./helper-assets.js";

const app = vi.hoisted(() => ({ isPackaged: false, getAppPath: vi.fn<() => string>() }));
vi.mock("electron", () => ({ app }));

function fixture() {
	const repo = realpathSync(mkdtempSync(join(tmpdir(), "pi-square-helper-")));
	const resources = join(repo, "resources");
	const desktop = join(repo, "apps", "desktop");
	const dev = join(repo, "apps", "ssh-helper", "dist");
	app.getAppPath.mockReturnValue(join(desktop, "dist", "main"));
	vi.spyOn(process, "cwd").mockReturnValue(repo);
	vi.stubEnv("PI_SQUARE_SSH_HELPER_DIR", join(repo, "override"));
	onTestFinished(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		app.isPackaged = false;
		rmSync(repo, { recursive: true, force: true });
	});
	return { resources, dev, repo };
}

function binary(root: string) {
	const directory = join(root, "linux-arm64");
	mkdirSync(directory, { recursive: true });
	const path = join(directory, "pi-square-ssh-helper");
	writeFileSync(path, "fixture");
	return path;
}

describe("远端 helper 二进制的定位", () => {
	const target = { os: "linux", arch: "arm64" } as const;
	it("打包缺失时不采用环境或工作区产物", () => {
		const { resources, dev, repo } = fixture();
		app.isPackaged = true;
		const previous = Object.getOwnPropertyDescriptor(process, "resourcesPath");
		Object.defineProperty(process, "resourcesPath", { configurable: true, value: resources });
		onTestFinished(() => {
			if (previous) Object.defineProperty(process, "resourcesPath", previous);
			else Reflect.deleteProperty(process, "resourcesPath");
		});
		binary(dev);
		binary(join(repo, "override"));
		expect(resolveSshHelperBinary(target)).toBeUndefined();
		const expected = binary(join(resources, "ssh-helper"));
		expect(resolveSshHelperBinary(target)).toBe(expected);
	});
	it("开发态以应用位置为准，不接受覆盖路径和硬链接", () => {
		const { dev, repo } = fixture();
		binary(join(repo, "override"));
		expect(resolveSshHelperBinary(target)).toBeUndefined();
		const expected = binary(dev);
		expect(resolveSshHelperBinary(target)).toBe(expected);
		linkSync(expected, join(repo, "alias"));
		expect(resolveSshHelperBinary(target)).toBeUndefined();
	});
	it.each(["TengenData", ".tengen2-backup", ".TENGEN_debug"])("不从旧产品目录 %s 选择远端程序", (root) => {
		const { repo } = fixture();
		const apps = join(repo, root, "apps");
		app.getAppPath.mockReturnValue(join(apps, "desktop", "dist", "main"));
		binary(join(apps, "ssh-helper", "dist"));
		expect(resolveSshHelperBinary(target)).toBeUndefined();
	});
	it("拒绝经目录链接选择其他位置的程序", () => {
		const { dev, repo } = fixture();
		const elsewhere = join(repo, "elsewhere");
		binary(elsewhere);
		mkdirSync(dev, { recursive: true });
		symlinkSync(join(elsewhere, "linux-arm64"), join(dev, "linux-arm64"), "junction");
		expect(resolveSshHelperBinary(target)).toBeUndefined();
	});
});
