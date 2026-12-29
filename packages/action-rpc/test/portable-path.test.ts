import { describe, expect, it } from "vitest";
import {
	fromPortablePiSquarePath,
	isPortablePiSquarePath,
	PI_SQUARE_HOME_TOKEN,
	toPortablePiSquarePath,
} from "../src/index.js";

describe("portable-path encoding and decoding", () => {
	it("encodes managed paths inside Windows PI_SQUARE_HOME regardless of drive letter casing", () => {
		const home = "C:\\Users\\xiao\\.pi-square";
		expect(
			toPortablePiSquarePath("c:\\Users\\xiao\\.pi-square\\conversation\\.pi-square\\sessions\\s1.jsonl", home),
		).toBe("$PI_SQUARE_HOME/conversation/.pi-square/sessions/s1.jsonl");
		expect(toPortablePiSquarePath("C:\\Users\\xiao\\.pi-square", home)).toBe(PI_SQUARE_HOME_TOKEN);
	});

	it("does not misclassify sibling directories with a shared prefix", () => {
		const home = "C:\\Users\\xiao\\.pi-square";
		const sibling = "C:\\Users\\xiao\\.pi-square-dev\\conversation\\s1.jsonl";
		expect(toPortablePiSquarePath(sibling, home)).toBe(sibling);
	});

	it("preserves external paths, ssh URIs, and already-portable paths", () => {
		const home = "C:\\Users\\xiao\\.pi-square";
		expect(toPortablePiSquarePath("D:\\Projects\\my-app", home)).toBe("D:\\Projects\\my-app");
		expect(toPortablePiSquarePath("ssh://devbox/home/me/repo", home)).toBe("ssh://devbox/home/me/repo");
		expect(toPortablePiSquarePath("$PI_SQUARE_HOME/workspace/demo", home)).toBe("$PI_SQUARE_HOME/workspace/demo");
	});

	it("decodes portable paths to the active PI_SQUARE_HOME and preserves legacy absolute paths", () => {
		const newHome = "D:\\PiSquareData";
		expect(fromPortablePiSquarePath("$PI_SQUARE_HOME/conversation/abc", newHome)).toBe(
			"D:\\PiSquareData\\conversation\\abc",
		);
		expect(fromPortablePiSquarePath("$PI_SQUARE_HOME", newHome)).toBe("D:\\PiSquareData");
		expect(fromPortablePiSquarePath("C:\\Users\\xiao\\.pi-square\\legacy.jsonl", newHome)).toBe(
			"C:\\Users\\xiao\\.pi-square\\legacy.jsonl",
		);
		expect(fromPortablePiSquarePath("ssh://host/repo", newHome)).toBe("ssh://host/repo");
	});

	it("does not resolve the previous product's token into this product's data root", () => {
		const old = "$TENGEN_HOME/agent";
		expect(isPortablePiSquarePath(old)).toBe(false);
		expect(fromPortablePiSquarePath(old, "D:\\PiSquareData")).toBe(old);
	});

	it("rejects path traversal segments escaping PI_SQUARE_HOME", () => {
		const escaped = "$PI_SQUARE_HOME/../../Windows/System32";
		expect(isPortablePiSquarePath(escaped)).toBe(true);
		expect(fromPortablePiSquarePath(escaped, "D:\\PiSquareData")).toBe(escaped);
	});

	it("不把其他产品的同级根重新解释为 pi-square 的相对路径", () => {
		for (const input of ["C:\\Users\\sample\\.tengen\\agent", "C:\\Users\\sample\\.tengen2\\agent"]) {
			expect(toPortablePiSquarePath(input, "C:\\Users\\sample\\.pi-square")).toBe(input);
		}
	});
});
