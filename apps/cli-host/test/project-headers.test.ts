import { expect, it } from "vitest";
import { projectRequestHeaders } from "../src/durable/text-binding.js";

it("客户端元数据按小写键稳定排序，只读取字面值", () => {
	expect(projectRequestHeaders(undefined)).toBeUndefined();
	expect(projectRequestHeaders({})).toBeUndefined();
	const input = {
		"X-Title": " HOST_NAME ",
		"X-Client-Name": "fixture",
		"User-Agent": "fixture/1.0",
		Referer: "https://example.invalid/page",
		Origin: "https://example.invalid",
		"HTTP-Referer": "https://example.invalid/",
		"Accept-Language": "zh-CN,en;q=0.8",
	};
	const result = projectRequestHeaders(input);
	expect(Object.entries(result ?? {})).toEqual([
		["accept-language", "zh-CN,en;q=0.8"],
		["http-referer", "https://example.invalid/"],
		["origin", "https://example.invalid"],
		["referer", "https://example.invalid/page"],
		["user-agent", "fixture/1.0"],
		["x-client-name", "fixture"],
		["x-title", "HOST_NAME"],
	]);
	expect(input["X-Title"]).toBe(" HOST_NAME ");
});

it("拒绝认证、密钥、Cookie、代理、路由覆盖和传输控制，不回显输入", () => {
	for (const name of [
		"Authorization",
		"Cookie",
		"Host",
		"Connection",
		"Transfer-Encoding",
		"Content-Length",
		"Proxy-Authorization",
		"Forwarded",
		"OpenAI-Organization",
		"X-Auth-Token",
		"x-Api-Key",
		"X-ApiKey",
		"X-Service-Secret",
		"X-Cookie",
		"X-Forwarded-Host",
		"X-Forwarded-For",
		"X-Real-IP",
		"X-Original-URL",
		"X-HTTP-Method-Override",
		"X-Proxy-Id",
		"X-Redirect-Target",
		"X-Connection",
		"X-Route",
		"X-Upstream",
		"X-Request-Id\r\n",
		"X-Title:",
		"X_Forwarded_For",
		"__proto__",
	]) {
		expect(() => projectRequestHeaders({ [name]: "private-value" }), name).toThrow(
			/^Invalid project request headers$/,
		);
	}
});

it("拒绝重复、非普通对象、动态值、控制字符和超限输入，不触发访问器", () => {
	const getter = () => {
		throw new Error("Header accessor was invoked");
	};
	const batch = (count: number, width: number) =>
		Object.fromEntries(Array.from({ length: count }, (_, i) => [`x-${i}`, "a".repeat(width)]));
	for (const input of [
		null,
		[],
		"headers",
		new Map(),
		Object.create({ "X-Test": "inherited" }),
		Object.defineProperty({}, "X-Title", { get: getter, enumerable: true }),
		{ "X-Title": "good", "x-title": "bad" },
		{ [`X-${"a".repeat(63)}`]: "too long" },
		batch(33, 1),
		batch(1, 1025),
		batch(8, 1024),
		...[0, false, "", " ", "a\r\nb", "a\tb", "a\0b", "a\x7fb", "!run", `\${HOME}`, "$(run)"].map((value) => ({
			"X-Title": value,
		})),
	]) {
		expect(() => projectRequestHeaders(input)).toThrow(/^Invalid project request headers$/);
	}
	expect(projectRequestHeaders(batch(32, 1))).toEqual(batch(32, 1));
});
