import { describe, expect, it } from "vitest";
import {
	addPresetHeaderRow,
	createHeaderRow,
	headersRecordToRows,
	mergeHeadersFromJson,
	rowsToHeadersRecord,
	serializeHeadersJson,
} from "./provider-headers";

describe("provider-headers", () => {
	it("converts between header records and rows while trimming and skipping blank keys", () => {
		const rows = [
			...headersRecordToRows({ "User-Agent": "pi-square", "X-Title": "App" }),
			createHeaderRow("   ", "ignored"),
			createHeaderRow(" X-Custom ", " value "),
		];

		expect(rowsToHeadersRecord(rows)).toEqual({
			"User-Agent": "pi-square",
			"X-Title": "App",
			"X-Custom": "value",
		});
		expect(rowsToHeadersRecord([createHeaderRow("", "")])).toBeUndefined();
	});

	it("adds preset headers without duplicating existing keys and reuses empty rows", () => {
		const withEmpty = [createHeaderRow("", "")];
		const afterFirst = addPresetHeaderRow(withEmpty, { key: "User-Agent", defaultValue: "pi-square" });
		expect(afterFirst).toHaveLength(1);
		expect(afterFirst[0]).toMatchObject({ key: "User-Agent", value: "pi-square" });

		// 已存在同名且有值时不覆盖也不重复新增。
		const customUa = afterFirst.map((row) => ({ ...row, value: "Custom-UA" }));
		const afterDuplicate = addPresetHeaderRow(customUa, { key: "user-agent", defaultValue: "pi-square" });
		expect(afterDuplicate).toHaveLength(1);
		expect(afterDuplicate[0]?.value).toBe("Custom-UA");

		// 已存在同名但值为空时自动补上预设默认值。
		const emptyVal = [{ ...afterFirst[0]!, value: "" }];
		const afterFill = addPresetHeaderRow(emptyVal, { key: "User-Agent", defaultValue: "pi-square" });
		expect(afterFill[0]?.value).toBe("pi-square");
	});

	it("imports and merges JSON headers while rejecting invalid shapes", () => {
		expect(mergeHeadersFromJson([], "")).toEqual({ ok: false, reason: "empty" });
		expect(mergeHeadersFromJson([], "{not-json}")).toEqual({ ok: false, reason: "invalid-json" });
		expect(mergeHeadersFromJson([], '["a", "b"]')).toEqual({ ok: false, reason: "not-object" });
		expect(mergeHeadersFromJson([], '{"nested": {"a": 1}}')).toEqual({ ok: false, reason: "not-object" });
		expect(mergeHeadersFromJson([], "{}")).toEqual({ ok: false, reason: "empty" });

		const existing = [createHeaderRow("user-agent", "old"), createHeaderRow("", "")];
		const merged = mergeHeadersFromJson(existing, '{"User-Agent": "pi-square", "X-Title": "MyApp", "X-Count": 2}');
		expect(merged.ok).toBe(true);
		if (!merged.ok) return;
		expect(rowsToHeadersRecord(merged.rows)).toEqual({
			"User-Agent": "pi-square",
			"X-Title": "MyApp",
			"X-Count": "2",
		});
	});

	it("serializes configured headers to formatted JSON", () => {
		const json = serializeHeadersJson([createHeaderRow("User-Agent", "pi-square"), createHeaderRow("", "skip")]);
		expect(JSON.parse(json)).toEqual({ "User-Agent": "pi-square" });
	});
});
