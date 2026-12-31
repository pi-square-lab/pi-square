import { isProxy } from "node:util/types";

const clientMetadata = new Set(["user-agent", "referer", "http-referer", "origin", "accept-language"]);
// 扩展头同样不能改写凭据、代理、路由、连接或请求语义。匹配前消去连字符，兼顾 APIKey / API-Key 等写法。
const reservedExtension = [
	/auth|key|token|secret|credential|cookie|session|signature|password|bearer|csrf|xsrf|jwt|cert|ssl|tls|identity/,
	/host|forward|proxy|realip|clientip|remoteaddr|^xip$|origin|referer|route|routing|redirect|rewrite|upstream|backend/,
	/target|url|uri|path|endpoint|destination|override|method|protocol|scheme|port|via|envoy|accel|stainless/,
	/connection|upgrade|transfer|encoding|contentlength|websocket|hopbyhop|keepalive|trailer/,
];

function invalid(): never {
	throw new Error("Invalid project request headers");
}

/** Desktop 与独立 Host 各校验一次。只复制字面值，不读取环境变量、执行命令或在错误中回显输入。 */
export function projectRequestHeaders(input: unknown): Record<string, string> | undefined {
	if (input === undefined) return;
	if (!input || typeof input !== "object" || isProxy(input)) invalid();
	const prototype = Object.getPrototypeOf(input);
	if (prototype !== Object.prototype && prototype !== null) invalid();
	const names = Reflect.ownKeys(input);
	if (!names.length) return;
	if (names.length > 32) invalid();
	const result: Record<string, string> = {};
	let size = 0;
	for (const name of names) {
		if (typeof name !== "string" || name.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/i.test(name)) invalid();
		const key = name.toLowerCase();
		if (!clientMetadata.has(key)) {
			const compact = key.replaceAll("-", "");
			if (!key.startsWith("x-") || reservedExtension.some((rule) => rule.test(compact))) invalid();
		}
		const field = Object.getOwnPropertyDescriptor(input, name);
		const value: unknown = field?.value;
		if (
			Object.hasOwn(result, key) ||
			!field?.enumerable ||
			typeof value !== "string" ||
			value.length > 1024 ||
			!/^[ -~]+$/.test(value) ||
			!value.trim() ||
			/^\s*!|\$\{|\$\(/.test(value)
		)
			invalid();
		size += key.length + value.length;
		if (size > 8192) invalid();
		result[key] = value.trim();
	}
	// 头顺序不属于授权身份；让主进程可以直接对规范化快照计算摘要。
	return Object.fromEntries(
		Object.keys(result)
			.sort()
			.map((key) => [key, result[key]]),
	);
}
