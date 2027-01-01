// @vitest-environment jsdom

import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { BotAvatar } from "./BotAvatar";

it.each([false, true])("默认助手头像保留随主题着色的 π² 字形和按钮提示（活跃：%s）", (active) => {
	const host = document.createElement("div");
	host.innerHTML = renderToStaticMarkup(<BotAvatar active={active} title="助手" />);
	const button = host.querySelector("button");
	expect(button?.title).toBe("助手");
	const glyph = button?.querySelector("svg");
	expect(glyph?.getAttribute("aria-hidden")).toBe("true");
	expect(glyph?.getAttribute("stroke")).toBe("currentColor");
	// 主字形和右上角的平方标记都需要显示，避免只剩 π。
	expect(glyph?.querySelectorAll("path[d]")).toHaveLength(2);
});
