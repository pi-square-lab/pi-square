import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import type { Model } from "@tengen/ai";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const identifier = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

// 仅由 Desktop Debug 的私有 fork 创建。路径和模型标识不是授权凭据，真实端点只由 Host 获取。
export function managedScope(role: "worker" | "host") {
	if (!process.connected || !process.send || process.env.TENGEN_DURABLE_ROLE !== role || process.argv.length !== 7) {
		throw new Error("Expected private managed IPC");
	}
	const [cwd, family, revision, provider, modelId] = process.argv.slice(2);
	if (
		!isAbsolute(cwd) ||
		!/^durable-model-[a-zA-Z0-9]{6}$/.test(basename(cwd)) ||
		!uuid.test(family) ||
		!uuid.test(revision) ||
		!identifier.test(provider) ||
		!identifier.test(modelId) ||
		`${provider}/${modelId}`.length > 256 ||
		realpathSync.native(cwd) !== cwd
	)
		throw new Error("Invalid managed binding");
	const marker = join(cwd, "owner");
	const owner = lstatSync(marker);
	if (!owner.isFile() || owner.nlink !== 1 || owner.size > 32 || readFileSync(marker, "utf8") !== String(process.ppid))
		throw new Error("Unknown managed owner");

	const model = {
		provider,
		id: modelId,
		name: modelId,
		api: "openai-responses",
		baseUrl: "",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8192,
		maxTokens: 64,
	} satisfies Model<"openai-responses">;
	return { scope: { cwd, family, revision, subject: "managed-text", agentId: "coding-agent" }, model };
}
