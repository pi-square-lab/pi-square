import { expect, it } from "vitest";
import { toPiSquareFileUrl } from "../src/cards/file-url";

it("converts a Windows path into a valid pi-square-file URL", () => {
	const url = toPiSquareFileUrl(String.raw`C:\Users\flowerwine\.pi-square\conversation\frame 1.png`);

	expect(url).toBe("pi-square-file://local/C:/Users/flowerwine/.pi-square/conversation/frame%201.png");
	expect(new URL(url)).toMatchObject({ host: "local", pathname: "/C:/Users/flowerwine/.pi-square/conversation/frame%201.png" });
});

it("preserves the leading separator of a POSIX path", () => {
	expect(toPiSquareFileUrl("/home/user/frame.png")).toBe("pi-square-file://local/home/user/frame.png");
});
