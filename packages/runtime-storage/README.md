# @pi-square/runtime-storage

本包提供与平台无关的会话文档协议。包根和 `@pi-square/runtime-storage/conversation` 导出相同的合同，不访问文件系统、进程、数据库或宿主环境。

- 文档、命令、读取和写入接口沿用 `@pi-square/runtime-core/conversation` 的类型。
- `ConversationDocumentCommandSchema` 和 `isConversationDocumentCommand` 校验文档命令。Durable 控制端与 Worker 使用该 Schema 检查追加消息的作者、角色、正文和附件；结构校验不代替宿主授权或写者的修订校验。
- `ConversationDocumentEntrySchema`、`ConversationMessageSchema` 和 `StoredSessionEventSchema` 校验文档条目、消息和会话事件，包括用量与失败诊断。
- `ConversationStorageError` 和 `CONVERSATION_STORAGE_ERROR_CODES` 表达存储错误及其原因。

本包不再提供 JSONL V1/V2 文件格式、读取或导入入口、文件锁租约、仓储和持久化工厂。会话存储与写者归属由受管后端负责，旧文件不是文档命令或会话事件的合法输入。
