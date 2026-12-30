import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createNodeConfigurationValueResolver } from "./configuration-value-resolver.js";

describe("Node configuration value resolver", () => {
	it("resolves environment names, literals, and headers", () => {
		const resolver = createNodeConfigurationValueResolver({
			environment: { TOKEN: "secret", EMPTY: "" },
		});

		expect(resolver.resolve("TOKEN")).toBe("secret");
		expect(resolver.resolve("env:TOKEN")).toBe("secret");
		expect(resolver.resolve("$TOKEN")).toBe("secret");
		expect(resolver.resolve(`\${TOKEN}`)).toBe("secret");
		expect(resolver.resolve("env:MISSING")).toBeUndefined();
		expect(resolver.resolve("$MISSING")).toBeUndefined();
		expect(resolver.resolve(`\${MISSING}`)).toBeUndefined();
		expect(resolver.resolve("env:EMPTY")).toBeUndefined();
		expect(resolver.resolve("literal")).toBe("literal");
		expect(resolver.resolveHeaders({ Authorization: "TOKEN", Empty: "!exit 1" })).toEqual({
			Authorization: "secret",
		});
	});

	it("新配置不解析旧产品变量或将旧变量名作为凭证", () => {
		const accessed: string[] = [];
		const environment = new Proxy(
			{ TENGEN_TOKEN: "retired", TENGEN2_TOKEN: "retired", PI_SQUARE_SAMPLE: "current" },
			{
				get(source, key) {
					accessed.push(String(key));
					return Reflect.get(source, key);
				},
			},
		);
		const resolver = createNodeConfigurationValueResolver({ environment });
		for (const value of [
			"TENGEN_TOKEN",
			"$TENGEN2_TOKEN",
			`\${TENGEN_TOKEN}`,
			"env:tengen2_token",
			"env:Tengen_TOKEN",
		]) {
			expect(resolver.resolve(value)).toBeUndefined();
		}
		expect(resolver.resolveHeaders({ Old: "env:TENGEN_TOKEN", Current: "PI_SQUARE_SAMPLE" })).toEqual({
			Current: "current",
		});
		expect(accessed).toEqual(["PI_SQUARE_SAMPLE"]);
	});

	it("命令只继承当前环境，不继承旧产品变量", () => {
		onTestFinished(() => {
			vi.unstubAllEnvs();
		});
		vi.stubEnv("TENGEN2_ISOLATION_PROBE", "synthetic");
		vi.stubEnv("PI_SQUARE_ISOLATION_PROBE", "current");
		const resolver = createNodeConfigurationValueResolver();
		const code = "process.stdout.write(process.env.TENGEN2_ISOLATION_PROBE || process.env.PI_SQUARE_ISOLATION_PROBE)";
		expect(resolver.resolve(`cmd:"${process.execPath}" -e "${code}"`)).toBe("current");
	});

	it("supports cmd: prefix identically to ! command execution", () => {
		const resolver = createNodeConfigurationValueResolver();
		const command = `cmd:"${process.execPath}" -e "process.stdout.write('from-cmd')"`;

		expect(resolver.resolve(command)).toBe("from-cmd");
	});

	it("caches command results until explicitly cleared", () => {
		const resolver = createNodeConfigurationValueResolver();
		const command = `!"${process.execPath}" -e "process.stdout.write(String(Date.now()))"`;
		const first = resolver.resolve(command);

		expect(first).toBeTruthy();
		expect(resolver.resolve(command)).toBe(first);
		resolver.clearCache();
		expect(resolver.resolve(command)).toBeTruthy();
	});
});
