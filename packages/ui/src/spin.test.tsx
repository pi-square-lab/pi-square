// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test } from "vitest";
import { Spin } from "./spin";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

test("并列加载指示器共享产品样式，独立引用各自的滤镜，只有具名实例播报状态", async () => {
	const container = document.createElement("div");
	const root = createRoot(container);
	try {
		await act(async () => root.render(<><Spin label="加载中" /><Spin /></>));
		expect(container.querySelector('[role="status"]')?.getAttribute("aria-label")).toBe("加载中");
		expect(container.querySelectorAll('[data-slot="spin"][aria-hidden="true"]')).toHaveLength(1);
		const ids = new Set<string>();
		for (const spin of container.querySelectorAll('[data-slot="spin"]')) {
			const id = spin.querySelector("filter")?.id;
			expect(id).toMatch(/^pi-square-spin-/);
			expect(spin.querySelector<HTMLElement>(".pi-square-spin")?.style.filter).toBe(`url(#${id})`);
			if (id) ids.add(id);
		}
		expect(ids.size).toBe(2);
	} finally {
		await act(async () => root.unmount());
	}
});
