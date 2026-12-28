# SDK

进程内嵌入 Coding Agent。类型与完整签名见 `@tengen/coding-agent/sdk` 与 `src/public-api/sdk/`。

## 创建会话

```typescript
import { createCodingAgentSession } from "@tengen/coding-agent/sdk";

const { session, diagnostics } = await createCodingAgentSession({
  storage: { kind: "memory" },
});

const unsub = session.subscribe((event) => {
  // event.type: message_update | tool_execution_* | agent_* | ...
});

await session.prompt("列出当前目录文件");
unsub();
await session.close();
```

存储意图：

| `storage.kind` | 含义 |
|----------------|------|
| `memory` | 不落盘 |
| `file-create` | 新建会话文件（需 `conversationDir`） |
| `file-resume` | 恢复已有会话（需 `conversationDir` + `sessionPath`） |

离线列会话用 `createCodingAgentSessionCatalog()`，与活动 Session 生命周期无关。

多 Session 生命周期：`createCodingAgentHost()`。共享 Auth / Model / Settings 时用 `@tengen/coding-agent/host-services`。

## 受信宿主绑定持久化产品会话

`@tengen/coding-agent/host-services` 的 `createCodingAgentProductSession()` 用于宿主已解析好产品资源的场景。它返回原有的 `{ session }` 门面，不改变 `createCodingAgentSession()`、`createCodingAgentHost()` 或默认文件目录的行为。

```typescript
import { createCodingAgentProductSession } from "@tengen/coding-agent/host-services";
import { createDurableProductRuntime } from "@tengen/runtime-pi-durable";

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
- 对同一会话，用相同 `messageId` 和原输入重提可找回 Durable 准入结果，不会再发起该轮；同键异文拒绝。普通后端不承诺此去重语义。完整示例见[隔离流程测试](../test/durable-backend/sdk-session.test.ts)。

## 公开子路径

| 需求 | 导入 |
|------|------|
| 写 Extension | `@tengen/coding-agent` / `@tengen/coding-agent/extensions` |
| 嵌入 Session | `@tengen/coding-agent/sdk` |
| RPC | `@tengen/coding-agent/rpc` |
| Runtime 组合 | `@tengen/coding-agent/runtime` / `composition` |
| 宿主服务 | `@tengen/coding-agent/host-services` |
| Settings | `@tengen/coding-agent/settings` |
| Profile | `@tengen/coding-agent/profile` |
| 资源 | `@tengen/coding-agent/resources` |
| 历史会话 | `@tengen/coding-agent/historical-sessions` |

包根不再导出 `createAgentSession` / `SessionManager` 等旧 API。

## 能力摘要

Session 支持：prompt / steer / follow-up、abort、模型与 thinking、工具开关、compaction、retry、会话 new/switch/fork、资源 reload、bash、HTML export。

资源可用路径或内联值（Skill、prompt template、extension path、context file）；动态来源用 `skillSources` / `extensionSources`（`id + revision`），下一轮 prompt 或 `reload()` 生效。

示例：`examples/sdk/`。
