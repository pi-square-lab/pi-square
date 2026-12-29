import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TocActions } from "../components/toc-actions";
import { baseOptions } from "../lib/layout.shared";
import { buildPageActionLinks } from "../lib/page-actions";

describe("buildPageActionLinks", () => {
	it.each([
		["zh", "查看 Markdown"],
		["en", "View Markdown"],
	] as const)("%s keeps page actions local instead of sharing a URL with an external service", (language, label) => {
		const options = baseOptions(language);
		expect(options.githubUrl).toBe("https://github.com/pi-square-lab/pi-square");
		expect(options.links ?? []).toEqual([]);
		const markup = renderToStaticMarkup(createElement(TocActions, { path: "/core/overview/", language }));
		const markdownUrl = "/core/overview.md";
		expect([...markup.matchAll(/href="([^"]+)"/gu)].map((match) => match[1])).toEqual([markdownUrl]);
		expect(markup).toContain(label);
		expect(buildPageActionLinks({ language, markdownUrl })).toEqual([
			{ id: "markdown", href: markdownUrl, external: false, label },
		]);
	});
});
