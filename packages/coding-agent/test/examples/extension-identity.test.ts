import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// 这些是源码示例，不是宿主可安装的扩展。GitLab 的演示脚本会连接真实服务，不能作为测试执行。
describe("独立示例的包身份", () => {
	it.each(["custom-provider-anthropic", "custom-provider-gitlab-duo", "custom-provider-qwen-cli", "with-deps"])(
		"%s 的清单和入口不引用旧产品",
		(name) => {
			const directory = join(import.meta.dirname, "../../examples/extensions", name);
			const manifest: unknown = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
			expect(manifest).toMatchObject({ name: `pi-square-extension-${name}` });
			const entry = readFileSync(join(directory, "index.ts"), "utf8");
			expect(entry).toContain('from "@pi-square/coding-agent"');
			expect(entry).not.toMatch(/@tengen(?:-agent)?\//);
			if (name === "custom-provider-gitlab-duo") {
				const example = readFileSync(join(directory, "test.ts"), "utf8");
				expect(example).toContain('from "@pi-square/ai"');
				expect(example).not.toMatch(/\.tengen|TENGEN_/);
			}
		},
	);
});
