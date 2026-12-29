# SDK

进程内嵌入 Coding Agent。类型与完整签名见 `@pi-square/coding-agent/sdk` 与 `src/public-api/sdk/`。

## 创建会话

pi-square 的 `/sdk` 仅接受受信宿主显式提供的 `CreateCodingAgentSessionOptions`。不提供零配置启动、内存后备、旧文件导入或用户目录自动发现。原 `createCodingAgentHostWithServices()` 调用方须改为给每个会话传递完整产品绑定，不能仅提供模型或凭据。

```typescript
import { createCodingAgentHost, createCodingAgentSessionCatalog, type CreateCodingAgentSessionOptions } from "@pi-square/coding-agent/sdk";

export async function submit(options: CreateCodingAgentSessionOptions, text: string, messageId: string) {
  const host = createCodingAgentHost();
  try {
    const { session } = await host.createSession(options);
    await session.prompt(text, { messageId });
  } finally {
    await host.close();
  }
  return createCodingAgentSessionCatalog({ cwd: options.composition.cwd,
    conversationDir: options.storage.conversationDir, directory: options.directory }).list();
}
```

单会话可直接调用 `createCodingAgentSession(options)`，返回 `{ session, diagnostics }`，使用完毕须关闭。`file-create` 需要 `conversationDir`；`file-resume` 还需原 `sessionPath`。只读目录不打开写者，权限变化后重新查询。见[示例](../examples/sdk/README.md)。

## 待发消息

在模型流中调用 `await session.steer(text)` 或 `await session.followUp(text)`。`clearQueue()` 已改为异步：使用 `const { steering, followUp } = await session.clearQueue()`，仅在 Pi Inbox 确认移除后才把草稿交还调用方。失败时重新读取当前会话状态，不使用本地副本补发。关闭并重开后不会恢复已清空的消息。

## 受信宿主绑定持久化产品会话

以下为仓内宿主装配示意。Pi 包是宿主实现依赖，不是公开 SDK 调用方需要另行安装的包。

```typescript
import { createCodingAgentProductSession } from "@pi-square/coding-agent/host-services";
import { createDurableProductRuntime } from "@pi-square/runtime-pi-durable";

// 下列配置和目录服务均来自受信嵌入方，不接受模型或 RPC 直接提供。
const { session } = await createCodingAgentProductSession({
  storage: { kind: "file-create", conversationDir },
  product: createDurableProductRuntime({ directory: conversationDir, revision, stream }),
  directory,
  composition,
});
try {
  const first = session.sessionFile!;
  await session.prompt("整理材料", { messageId: "request-1" });
  await session.newSession();
  await session.switchSession(first);
  await session.prompt("继续整理");
} finally {
  await session.close();
}
```

- `composition` 提供工作目录 `cwd`、初始模型、模型目录、工具与执行环境等产品资源。`product` 的后端和持久化必须来自同一个独占实例。关闭后重建实例，用同一绑定和 `storage: { kind: "file-resume", conversationDir, sessionPath: first }` 继续；不能把原生路径交给 JSONL 入口。
- `directory` 由宿主持有：`catalog` 是该目录的 `RuntimeSessionCatalog`；`createSessionId()` 分配新身份；`resolveSessionId(root, path)` 按当前许可返回已批准身份，撤权后返回 `undefined`；`resolveSessionPath(root, id)` 返回对应的精确原生路径。恢复和切换均核对路径、目录归属及当前授权。使用专用根目录，不借助默认文件目录或路径猜测授权。活动能力的撤销和在途操作停止仍由原宿主绑定负责。
- 只启用 `sandbox`，不安装直接 Bash、JSONL `setup`、自动重试或通用子代理。新建时即使指定 `sessionId`，也必须可通过目录双向确认该身份。支持独立存储族之间的切换，不支持携带父会话的新建、活动 `fork()` 或 `exportForkToNewFile()`。权限、工具审批与模型调用仍由受信资源提供方负责。错根、错代、争写或恢复失败不会换执行器重试。
- 若需 `sendCustomMessage()`，由宿主在独立的新族使用专属 `revision` 并向 `createDurableProductRuntime` 传入 `contextDelivery: { signal }`。空闲时默认只记录；`{ triggerTurn: true }` 会发起模型调用并等待终态。`display: false` 不等于禁止发送给模型。忙时、排队投递模式、撤权和未核账时拒绝。旧族不能添加此能力，新族须由匹配的宿主版本重开；不自动补发，不能像用户请求那样依赖同键重提。
- 对同一会话，用相同 `messageId` 和原输入重提可找回 Durable 准入结果，不会再发起该轮；同键异文拒绝。完整示例见[隔离流程测试](../test/durable-backend/sdk-session.test.ts)。

**S7 迁移**：产品会话配置拒绝旧字段 `automaticRetry`（包括 `false`），调用方应移除该字段。不再提供宿主回合执行工厂、`setAutoRetryEnabled`、`abortRetry`、重试状态或 `auto_retry_*` 事件。`prompt()` 直接等待受管回执；终态失败抛错，同一 `messageId` 重提只核对原提交。缺少回执不能推断成功，也不能改用新键自动补发。`/historical-sessions` 和按路径读取旧文件的 HTML 导出已移除。

## 公开子路径

| 需求 | 导入 |
|------|------|
| 写 Extension | `@pi-square/coding-agent` / `@pi-square/coding-agent/extensions` |
| 嵌入 Session | `@pi-square/coding-agent/sdk` |
| RPC | `@pi-square/coding-agent/rpc` |
| Runtime 组合 | `@pi-square/coding-agent/runtime` / `composition` |
| 宿主服务 | `@pi-square/coding-agent/host-services` |
| Settings | `@pi-square/coding-agent/settings` |
| Profile | `@pi-square/coding-agent/profile` |
| 资源 | `@pi-square/coding-agent/resources` |

包根不再导出 `createAgentSession` / `SessionManager` 等旧 API。

## 能力边界

会话门面不授予系统权限。工具、模型和资源来自当前宿主授权，未授权能力不能通过旧接口或消息内容启用。
