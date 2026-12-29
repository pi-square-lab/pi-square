# 受信宿主中的 SDK 示例

这些 TypeScript 模块只导出函数。导入时不会创建会话、查询目录或发送消息。调用方必须是能签发 `CreateCodingAgentSessionOptions` 的受信宿主；请勿把外部请求直接当成绑定。

| 示例 | 用法 |
| --- | --- |
| [01-minimal.ts](./01-minimal.ts) | `runPrompt(options, text, messageId, onText)` 提交一次输入，转发可用的文本增量，并在结束时关闭会话。 |
| [05-tools.ts](./05-tools.ts) | `observeTools(options, text, messageId, report)` 通过 `createCodingAgentHost()` 管理会话，只报告工具调用 ID、名称和状态。订阅不会授予工具权限。 |
| [11-sessions.ts](./11-sessions.ts) | `sessionCatalog(options)` 返回受管目录；用 `list()` 列出候选会话或用 `findRecent()` 查询最近一条。`resumeSession(options)` 打开已获准恢复的会话并读取最近回复，不提交新消息。 |

## 宿主需要提供什么

从 `@pi-square/coding-agent/sdk` 导入 `CreateCodingAgentSessionOptions`。宿主把同一授权范围内的四部分一起交给示例：

- `composition` 指定工作区 `cwd`、模型及产品策略。模型凭据、系统提示、上下文和工具权限由宿主负责。
- `product` 提供配套的 `createBackend` 与 `createConversationPersistence`。
- `directory` 提供受管目录、会话身份分配和路径核验。
- `storage` 指明本次要新建还是恢复会话，`conversationDir` 必须与该绑定匹配。

## 查询、恢复与重提

先查询目录，让用户选定目标。没有可用记录时，不自动新建。目录摘要只用于选择；恢复前由宿主核实当前授权，签发目标会话的完整 `file-resume` 绑定。只想读取最近回复时调用 `resumeSession`；要继续对话时将恢复绑定直接交给 `runPrompt`。恢复失败时向调用方返回错误，不尝试其他目录。

同一会话重提同一条输入时，沿用原 `messageId` 和原文。新输入使用新键。重提可能不产生新的文本增量或工具事件；`lastAssistantText` 反映当前会话的最近回复，可能为空，也可能来自后续轮次。两个提交示例各自会发送一次输入，不要把它们串起来当作一次提交。
