# 独立 CLI 不自动装配产品服务目录

状态：采用。2026-12-30。

## 背景

`createCodingAgentBootstrap` 曾将默认服务地址写回全局设置，并将服务令牌与环境覆盖的地址组合。普通启动和 `--offline` 均可发起模型目录请求。只删除默认地址仍会激活历史设置；只跳过启动请求，后续取模型凭据仍可能触发惰性加载。

## 决策与迁移

- 引导只使用宿主传入的 `modelRegistry`，不从 `serverUrl`、`serverToken` 或 `PI_SQUARE_SERVER_URL` 装配服务，不写回或删除这些设置。普通 CLI 与 Desktop 内嵌的 CLI RPC 使用同一策略。`--offline` 禁止启动联网，不禁止用户向独立配置的 Provider 显式提问。
- 移除引导参数 `serverUrlOverride` 与配置导出 `DEFAULT_SERVER_URL`、`ENV_SERVER_URL`。需要独立目录的嵌入者须在引导前显式为其模型运行时装配匹配的地址和授权并加载目录；不从旧产品继承。既有模型运行时 API 和本地 Provider 配置不变。
- 不改磁盘格式、不重签会话；失去模型绑定的会话按原规则拒绝，不改投其他服务。MCP 独立授权不属于此次模型目录引导。

验证：[CLI 配置及选模](../../apps/cli-host/test/coding-agent-bootstrap.test.ts)、[引导合同](../../packages/coding-agent/test/coding-agent-bootstrap.test.ts)和[显式远程装配](../../packages/coding-agent/test/model-remote-runtime.test.ts)。
