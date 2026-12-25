import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { attachmentPolicy, projectImages } from "../src/durable/project-attachments.js";

const cwd = resolve("workspace");
const root = resolve("private home", "image-cache");
const images = projectImages(root, "session-a");
const file = { kind: "file", path: join(cwd, "notes.txt") };
const photo = { kind: "image", path: join(root, "draft", "img-1.png") };

it("图片引用不授予工作区权限，工作区权限不授予读取任意图片", () => {
	const plain = attachmentPolicy(cwd, false, images).references;
	const workspace = attachmentPolicy(cwd, true, images).references;
	expect(plain.parse([photo])).toEqual([{ kind: "image", path: "img-1.png" }]);
	expect(plain.safeParse([file]).success).toBe(false);
	expect(workspace.parse([file, photo])).toEqual([
		{ kind: "file", path: "notes.txt" },
		{ kind: "image", path: "img-1.png" },
	]);
	expect(attachmentPolicy(cwd, true).references.safeParse([photo]).success).toBe(false);
	for (const path of [
		join(root, "session-b", "img-1.png"),
		`${root}/draft/../img-1.png`,
		`${root}/draft/x/y.png`,
		join(cwd, "x.png"),
		`${root}/draft/x.png:ads`,
	])
		expect(workspace.safeParse([{ kind: "image", path }]).success).toBe(false);
});

it("缓存路径只在交付时投影，普通文本、引号及摘要中的原生路径不泄露根目录", () => {
	const path = join(root, "session-a", "local.png");
	const text = `@"${photo.path.replaceAll("\\", "/")}" and @"${path}"`;
	const input = { role: "user" as const, content: [{ type: "text" as const, text }], timestamp: 1 };
	expect(images.project(input).content).toEqual([
		{ type: "text", text: '@"local-image:img-1.png" and @"local-image:local.png"' },
	]);
	expect(input.content[0].text).toBe(text);
	const summary = images.project({ ...input, content: JSON.stringify(input) });
	expect(summary.content).not.toContain("private home");
	expect(summary.content).toContain("local-image:local.png");
});
