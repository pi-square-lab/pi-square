import { textModel } from "@pi-square/cli-host/durable/text-binding";
import { expect, it } from "vitest";
import { resolveLocalModel, sessionCatalogModel, sessionModelKey } from "./session-model.js";

const service = {
	credentialRef: "fixture",
	baseUrl: "https://example.invalid",
	api: "openai-responses",
	models: [{ id: "chat", maxTokens: 256 }],
};

it("显式选模优先，已删除的选择不会改投默认服务，无偏好只取唯一候选", () => {
	const providers = { a: service, b: service };
	const config = { providers, defaultModel: "a/chat" };
	expect(sessionModelKey(config, "b/chat")).toBe("b/chat");
	expect(sessionModelKey(config)).toBe("a/chat");
	expect(sessionModelKey(config, "gone/chat")).toBe("gone/chat");
	expect(resolveLocalModel(providers, "gone", "chat", true)).toBe("model-unavailable");
	expect(sessionModelKey({ providers })).toBeUndefined();
	expect(sessionModelKey({ providers: { ...providers, a: { ...service, disabled: true } } })).toBe("b/chat");
});

it("只接受与服务一致的注册表头快照，原值不进入模型目录或专项", () => {
	const headers = { "User-Agent": "fixture" };
	const model = { ...textModel("a", "chat", 8192, 256), headers };
	const providers = { a: { ...service, headers } };
	const choice = resolveLocalModel(providers, "a", "chat", true);
	if (typeof choice === "string") throw new Error(choice);
	expect(sessionCatalogModel(model, choice.headers)).toEqual(textModel("a", "chat", 8192, 256));
	expect(model.headers).toEqual(headers);
	expect(sessionCatalogModel(model, undefined)).toBeUndefined();
	expect(sessionCatalogModel({ ...model, headers: { Authorization: "refused" } }, choice.headers)).toBeUndefined();
	expect(resolveLocalModel(providers, "a", "chat", false)).toBe("invalid-headers");
});
