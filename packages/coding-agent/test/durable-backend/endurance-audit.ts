import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { checkEnduranceSample } from "./endurance.js";

const modeSchema = z.enum(["fixed", "growing"]);
const positive = z.int().positive();
const ms = z.number().nonnegative();
const distribution = z.tuple([ms, ms, ms]).refine(([median, p95, max]) => median <= p95 && p95 <= max);
const sample = z.strictObject({
	mode: modeSchema,
	r: z.int().nonnegative(),
	n: positive,
	calls: positive,
	seconds: z.int().nonnegative(),
	privateByRole: z.tuple([positive, positive, positive]),
	priv: positive,
	handles: positive,
	rss: positive,
	db: positive,
	attach: distribution,
	prompt: distribution,
});
const summary = z.strictObject({
	mode: modeSchema,
	seconds: z.number().min(28800),
	n: z.literal(48100),
	exit: z.tuple([z.literal(0), z.literal(0)]),
});

// 文件只证明采样记录与子进程状态，控制命令的退出码须由调用端独立核实。
export function auditEndurance(mode: z.infer<typeof modeSchema>, text: string) {
	const lines = text.trimEnd().split(/\r?\n/);
	assert.equal(lines.length, 482, "Incomplete or duplicated endurance record");
	const end = summary.parse(JSON.parse(lines.pop()!));
	assert.equal(end.mode, mode);
	const rows: z.infer<typeof sample>[] = [];
	const growthMiB: number[] = [];
	for (const [r, line] of lines.entries()) {
		const row = sample.parse(JSON.parse(line));
		assert.equal(row.mode, mode);
		assert.equal(row.r, r);
		assert.equal(row.n, (r + 1) * 100);
		assert.equal(row.calls, mode === "fixed" ? 100 : row.n);
		assert.equal(Math.floor(row.seconds / 60), r, `Invalid minute ${r}`);
		assert.equal(
			row.priv,
			row.privateByRole.reduce((sum, bytes) => sum + bytes, 0),
		);
		rows.push(row);
		const growth = checkEnduranceSample(rows);
		if (growth !== undefined) growthMiB.push(growth);
	}
	const last = rows[480];
	assert.ok(last.seconds <= Math.round(end.seconds), "Summary predates last sample");
	assert.equal(growthMiB.length, 6);
	return {
		mode,
		seconds: end.seconds,
		n: end.n,
		calls: last.calls,
		peakBytes: Math.max(...rows.map((row) => row.priv)),
		handleIncrease: Math.max(...rows.slice(30).map((row) => row.handles)) - rows[30].handles,
		growthMiB,
	};
}

if (import.meta.main) {
	const [, , mode, file] = process.argv;
	assert.equal(process.argv.length, 4);
	console.log(JSON.stringify(auditEndurance(modeSchema.parse(mode), await readFile(file, "utf8"))));
}
