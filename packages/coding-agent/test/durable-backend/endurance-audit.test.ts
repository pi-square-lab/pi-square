import { expect, it } from "vitest";
import { auditEndurance } from "./endurance-audit.js";

const mib = 1024 ** 2;
function samples(mode: "fixed" | "growing") {
	return Array.from({ length: 481 }, (_, r) => {
		const n = (r + 1) * 100;
		const increase = Math.floor(r / 60) * 4 * mib;
		return {
			mode,
			r,
			n,
			calls: mode === "fixed" ? 100 : n,
			seconds: 60 * r + 6,
			priv: 300 * mib + increase,
			privateByRole: [100 * mib, 100 * mib, 100 * mib + increase],
			handles: r <= 30 ? 600 : 616,
			rss: 500 * mib,
			db: 12000000,
			attach: [1, 2, 3],
			prompt: [1, 2, 3],
		};
	});
}

const finish = { mode: "growing", n: 48100, seconds: 28806.1, exit: [0, 0] };
const text = (rows: unknown[]) => `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;

it.each(["fixed", "growing"] as const)("%s 全部 481 点与退出行一致才交付六个增长窗口", (mode) => {
	const result = auditEndurance(mode, text([...samples(mode), { ...finish, mode }]));
	expect(result).toEqual({
		mode,
		seconds: finish.seconds,
		n: 48100,
		calls: mode === "fixed" ? 100 : 48100,
		peakBytes: 332 * mib,
		handleIncrease: 16,
		growthMiB: [4, 4, 4, 4, 4, 4],
	});
});

it("两组同时中断或缺少退出行时不把已有窗口当作终态", () => {
	const rows = samples("growing");
	for (const incomplete of [rows.slice(0, 215), rows, [...rows, finish, finish]]) {
		expect(() => auditEndurance("growing", text(incomplete))).toThrow(/incomplete/i);
	}
	for (const changed of [{ exit: [0, 1] }, { n: 48000 }, { seconds: 28799 }, { seconds: 28800 }, { mode: "fixed" }]) {
		expect(() => auditEndurance("growing", text([...rows, { ...finish, ...changed }]))).toThrow();
	}
});

it("拒绝错序、错组、跳过一分钟、错请求数、角色合计或资源不符", () => {
	for (const change of [
		{ r: 179 },
		{ mode: "fixed" },
		{ n: 18000 },
		{ calls: 100 },
		{ seconds: 10860 },
		{ privateByRole: [1, 2, 3] },
		{ handles: 617 },
		{ prompt: [2, 1, 3] },
		{ priv: 1600 * mib, privateByRole: [500 * mib, 500 * mib, 600 * mib] },
	]) {
		const rows = samples("growing");
		Object.assign(rows[180], change);
		expect(() => auditEndurance("growing", text([...rows, finish]))).toThrow();
	}
	const rows = samples("growing");
	for (const row of rows.slice(420, 480)) {
		row.priv += 29 * mib;
		row.privateByRole[0] += 29 * mib;
	}
	expect(() => auditEndurance("growing", text([...rows, finish]))).toThrow(/33 MiB/);
});
