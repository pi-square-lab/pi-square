import { expect, it } from "vitest";
import { checkEnduranceSample, runEnduranceWorkload, windowsResources } from "./endurance.js";

const mib = 1024 ** 2;
const sample = (priv: number, handles = 600) => ({ priv, handles });

it("按最近秩比较预热后的完整小时，保留原基线的第 180 圈失败", () => {
	const rows = Array.from({ length: 181 }, (_, i) => sample((i < 120 ? 552.72265625 : 642.4296875) * mib));
	expect(() => checkEnduranceSample(rows.slice(0, 180))).not.toThrow();
	expect(() => checkEnduranceSample(rows)).toThrow(/89.70703125/);
	for (let i = 120; i < 150; i++) rows[i] = sample(rows[60].priv + 32 * mib);
	expect(checkEnduranceSample(rows)).toBe(32);
	rows[120].priv++;
	expect(() => checkEnduranceSample(rows)).toThrow(/growth/);
});

it("总私有内存和预热后句柄的边界均不能放宽", () => {
	const rows = Array.from({ length: 31 }, () => sample(100 * mib));
	expect(() => checkEnduranceSample([...rows, sample(1536 * mib, 616)])).not.toThrow();
	expect(() => checkEnduranceSample([...rows, sample(1536 * mib + 1)])).toThrow(/memory/);
	expect(() => checkEnduranceSample([...rows, sample(100 * mib, 617)])).toThrow(/handles/);
});

it.each(["fixed", "growing"] as const)("%s 两族两圈实测重开、请求计数和进程退出，不作为长稳结论", async (mode) => {
	const totals: number[] = [];
	const result = await runEnduranceWorkload(mode, 2, 2, async (round) => {
		expect(new Set(round.pids).size).toBe(3);
		if (process.platform === "win32" && round.r === 0) {
			const resources = windowsResources(round.pids);
			expect(resources.privateByRole).toHaveLength(3);
			expect(resources.privateByRole.reduce((sum, value) => sum + value, 0)).toBe(resources.priv);
			expect(resources.handles).toBeGreaterThan(0);
			expect(() => windowsResources([process.pid, process.pid, process.pid])).toThrow();
		}
		expect(round.attach).toHaveLength(2);
		expect(round.prompt).toHaveLength(2);
		expect(round.db).toBeGreaterThan(0);
		totals.push(round.calls);
	});
	expect(totals).toEqual([2, mode === "fixed" ? 2 : 4]);
	expect(result).toEqual({ n: 4, exit: [0, 0] });
});
