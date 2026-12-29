import { linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getPiSquareHomePath } from "@pi-square/action-rpc";
import {
	loadAgentMcpCredentials,
	loadPiSquareCredentials,
	normalizePiSquareBaseUrl,
	piSquareApiUrl,
	piSquareCredentialsPath,
} from "@pi-square/runtime-node/mcp";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const ENV_KEYS = ["PI_SQUARE_HOME", "PI_SQUARE_API_TOKEN", "PI_SQUARE_API_BASE_URL", "PI_SQUARE_SERVER_URL"] as const;

describe("pi-square credentials", () => {
	let home: string;
	let saved: Record<string, string | undefined>;

	beforeEach(() => {
		saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
		for (const key of ENV_KEYS) delete process.env[key];
		home = mkdtempSync(join(tmpdir(), "pi-square-creds-"));
		process.env.PI_SQUARE_HOME = home;
		getPiSquareHomePath();
	});

	afterEach(() => {
		rmSync(home, { recursive: true, force: true });
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});

	function writeAuthFile(payload: unknown): void {
		writeFileSync(piSquareCredentialsPath(), JSON.stringify(payload));
	}

	it("从 auth.json 读出凭据", () => {
		writeAuthFile({ baseUrl: "https://api.example.com", token: "tok" });

		expect(loadPiSquareCredentials()).toEqual({ baseUrl: "https://api.example.com", token: "tok" });
	});

	it("显式运行时目录不会读取用户默认凭据", () => {
		writeAuthFile({ baseUrl: "https://default.example.com", token: "default" });
		const isolatedHome = join(home, "isolated");
		getPiSquareHomePath({ env: { PI_SQUARE_HOME: isolatedHome } });

		expect(loadPiSquareCredentials(isolatedHome)).toBeNull();
		writeFileSync(
			piSquareCredentialsPath(isolatedHome),
			JSON.stringify({ baseUrl: "https://isolated.example.com", token: "isolated" }),
		);
		expect(loadPiSquareCredentials(isolatedHome)).toEqual({
			baseUrl: "https://isolated.example.com",
			token: "isolated",
		});
	});

	it("Agent 模型凭据不构成产品登录态，仅从登记的父根轮换产品凭据", () => {
		const agent = join(home, "agent");
		mkdirSync(agent);
		writeFileSync(join(agent, "auth.json"), JSON.stringify({ baseUrl: "https://model.invalid", token: "model" }));
		expect(loadAgentMcpCredentials(agent)).toBeNull();
		writeAuthFile({ baseUrl: "https://product.invalid", token: "product" });
		expect(loadAgentMcpCredentials(agent)?.token).toBe("product");
		expect(loadAgentMcpCredentials(join(home, "workspace"))).toBeNull();
	});

	it("文件不存在时返回 null 而不是抛错", () => {
		// 未登录是常态，不是异常；抛 ENOENT 会让调用方无从下手
		expect(loadPiSquareCredentials()).toBeNull();
	});

	it("文件内容损坏时返回 null", () => {
		writeFileSync(piSquareCredentialsPath(), "{ not json");

		expect(loadPiSquareCredentials()).toBeNull();
	});

	it("缺 token 或缺 baseUrl 都视为未登录", () => {
		writeAuthFile({ baseUrl: "https://api.example.com" });
		expect(loadPiSquareCredentials()).toBeNull();

		writeAuthFile({ token: "tok" });
		expect(loadPiSquareCredentials()).toBeNull();
	});

	it("环境变量优先于文件", () => {
		writeAuthFile({ baseUrl: "https://file.example.com", token: "file-token" });
		process.env.PI_SQUARE_API_TOKEN = "env-token";
		process.env.PI_SQUARE_API_BASE_URL = "https://env.example.com";

		expect(loadPiSquareCredentials()).toEqual({ baseUrl: "https://env.example.com", token: "env-token" });
	});

	it("PI_SQUARE_SERVER_URL 可作为 baseUrl 来源", () => {
		// 桌面端给子进程注入的是这个变量
		process.env.PI_SQUARE_API_TOKEN = "env-token";
		process.env.PI_SQUARE_SERVER_URL = "https://desktop.example.com/api/v1";

		expect(loadPiSquareCredentials()).toEqual({ baseUrl: "https://desktop.example.com", token: "env-token" });
	});

	it("拒绝旧根、未登记根及跨根硬链接，环境中单独提供的地址不能接收文件令牌", () => {
		for (const name of [".tengen", ".tengen2", "foreign"]) {
			const dir = join(home, name);
			mkdirSync(dir);
			writeFileSync(join(dir, "auth.json"), JSON.stringify({ baseUrl: "https://old.invalid", token: "synthetic" }));
			expect(loadPiSquareCredentials(dir)).toBeNull();
		}
		linkSync(join(home, "foreign", "auth.json"), join(home, "auth.json"));
		expect(loadPiSquareCredentials()).toBeNull();
		rmSync(join(home, "auth.json"));
		writeAuthFile({ baseUrl: "https://one.invalid", token: "synthetic" });
		process.env.PI_SQUARE_API_BASE_URL = "https://two.invalid";
		expect(loadPiSquareCredentials()).toBeNull();
	});

	it("每次调用都重读文件，不缓存", () => {
		// token 会轮换，缓存住就等于把过期凭据钉死在连接上
		writeAuthFile({ baseUrl: "https://api.example.com", token: "old" });
		expect(loadPiSquareCredentials()?.token).toBe("old");

		writeAuthFile({ baseUrl: "https://api.example.com", token: "new" });
		expect(loadPiSquareCredentials()?.token).toBe("new");
	});
});

describe("normalizePiSquareBaseUrl", () => {
	it("剥掉尾部斜杠与 API 前缀", () => {
		expect(normalizePiSquareBaseUrl("https://a.com/")).toBe("https://a.com");
		expect(normalizePiSquareBaseUrl("https://a.com/api/v1")).toBe("https://a.com");
		expect(normalizePiSquareBaseUrl("https://a.com/api/v2/")).toBe("https://a.com");
	});

	it("路径中段的 api/v1 不动", () => {
		// 只剥尾部，否则会误伤把服务挂在子路径下的部署
		expect(normalizePiSquareBaseUrl("https://a.com/api/v1/gateway")).toBe("https://a.com/api/v1/gateway");
	});
});

describe("piSquareApiUrl", () => {
	it("两种 baseUrl 写法拼出同一个 URL", () => {
		// 不归一就会拼出 /api/v1/api/v1/... 而 404
		expect(piSquareApiUrl("https://a.com", "/mcp")).toBe("https://a.com/api/v1/mcp");
		expect(piSquareApiUrl("https://a.com/api/v1", "/mcp")).toBe("https://a.com/api/v1/mcp");
	});
});
