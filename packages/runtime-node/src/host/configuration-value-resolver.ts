import { execSync } from "node:child_process";

export interface NodeConfigurationValueResolverOptions {
	readonly environment?: Readonly<Record<string, string | undefined>>;
	readonly commandTimeoutMs?: number;
}

export interface NodeConfigurationValueResolver {
	resolve(value: string): string | undefined;
	resolveHeaders(headers: Readonly<Record<string, string>> | undefined): Record<string, string> | undefined;
	clearCache(): void;
}

const EXPLICIT_ENV_PATTERN = /^env:([A-Z_][A-Z0-9_]*)$/i;
const SHELL_ENV_PATTERN = /^\$(?:\{([A-Z_][A-Z0-9_]*)\}|([A-Z_][A-Z0-9_]*))$/;
const COMMAND_PREFIX_PATTERN = /^cmd:([\s\S]+)$/i;
const retiredName = /^TENGEN2?_/i;

// 先按名称过滤，不能枚举键值对后才丢弃旧产品凭据。
function commandEnvironment() {
	const env: NodeJS.ProcessEnv = Object.create(null);
	for (const key of Object.keys(process.env)) if (!retiredName.test(key)) env[key] = process.env[key];
	return env;
}

/** Resolves literal, environment-backed, and `!command` / `cmd:...` configuration values for Node hosts. */
export function createNodeConfigurationValueResolver(
	options: NodeConfigurationValueResolverOptions = {},
): NodeConfigurationValueResolver {
	const environment = options.environment ?? process.env;
	const commandTimeoutMs = options.commandTimeoutMs ?? 10_000;
	const commandResultCache = new Map<string, string | undefined>();

	const resolveCommand = (command: string): string | undefined => {
		const cacheKey = `!${command}`;
		if (commandResultCache.has(cacheKey)) return commandResultCache.get(cacheKey);

		let result: string | undefined;
		try {
			const output = execSync(command, {
				env: commandEnvironment(),
				encoding: "utf-8",
				timeout: commandTimeoutMs,
				stdio: ["ignore", "pipe", "ignore"],
			});
			result = output.trim() || undefined;
		} catch {
			result = undefined;
		}
		commandResultCache.set(cacheKey, result);
		return result;
	};

	const resolve = (value: string): string | undefined => {
		const trimmed = value.trim();
		if (!trimmed) return undefined;

		if (trimmed.startsWith("!")) return resolveCommand(trimmed.slice(1));
		const commandMatch = COMMAND_PREFIX_PATTERN.exec(trimmed);
		if (commandMatch?.[1]) return resolveCommand(commandMatch[1]);

		// 显式环境变量引用（env:VAR / $VAR / ${VAR}）未设置时必须返回 undefined，绝不把占位文本当作密钥发出。
		const explicit = EXPLICIT_ENV_PATTERN.exec(trimmed)?.[1];
		const shell = SHELL_ENV_PATTERN.exec(trimmed);
		const reference = explicit ?? shell?.[1] ?? shell?.[2];
		const key = reference ?? trimmed;
		if (retiredName.test(key) || /^\$\{?tengen2?_/i.test(trimmed)) return undefined;
		return environment[key] || (reference ? undefined : value);
	};

	return {
		resolve,
		resolveHeaders(headers) {
			if (!headers) return undefined;
			const resolved: Record<string, string> = {};
			for (const [key, value] of Object.entries(headers)) {
				const resolvedValue = resolve(value);
				if (resolvedValue) resolved[key] = resolvedValue;
			}
			return Object.keys(resolved).length > 0 ? resolved : undefined;
		},
		clearCache() {
			commandResultCache.clear();
		},
	};
}

export const nodeConfigurationValueResolver = createNodeConfigurationValueResolver();

export function resolveNodeConfigurationValue(value: string): string | undefined {
	return nodeConfigurationValueResolver.resolve(value);
}

export function resolveNodeConfigurationHeaders(
	headers: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
	return nodeConfigurationValueResolver.resolveHeaders(headers);
}

export function clearNodeConfigurationValueCache(): void {
	nodeConfigurationValueResolver.clearCache();
}
