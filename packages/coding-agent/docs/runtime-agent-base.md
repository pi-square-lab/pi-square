# Coding Agent 与多主 Agent 基座

本文说明生产 `CodingAgentRuntimeComposition` 如何使用 `@pi-square/runtime-core/agents`。它补充
[Runtime Core 自定义 Agent 指南](../../runtime-core/docs/custom-agents.md)：后者解释通用基座，本文只解释 Coding Agent
这个复杂产品 Agent 的接线、配置和生命周期。唯一 Host 的所有权决策见
[持久化执行与宿主职责](../../../docs/adr/durable-agent-host-core.md)。

## 结论

Coding Agent 现在是 Registry 中 id 默认为 `coding-agent` 的普通主 Agent。它没有复制一套 Registry，也没有由另一主 Agent
派发。区别只在于它的 Session Definition 不是一段静态 Prompt，而是由产品 Composition 在创建会话时装配 Tool、MCP、
Skill、Plugin、Context、模型绑定和 Session Extension，再交给 `RuntimeHost.agents` 做唯一一次能力编译。

```text
应用 Composition Root
├── RuntimeObservationHub
└── RuntimeHost（唯一生命周期根）
    ├── Agent 控制面
    │   └── Registry: coding-agent revision N
    │       └── RuntimeAgentInstance（每个活动会话一个，创建时固定 revision N）
    │           └── RuntimeAgentSession（每个产品 Session 一个）
    │               └── Runtime Snapshot generation（每个 Turn 获取不可变 lease）
    └── RuntimeHostSessionBackend（平台持久化与产品 Session 端口）
```

生产链路是：

```text
createCodingAgentRuntimeComposition()
  -> 创建/取得 RuntimeHost 内置的 RuntimeAgentRuntime 控制面
  -> 复用工作区基础设施，等待 RuntimeHost 的 Session 创建请求
  -> 每个请求从 Registry 创建独立 RuntimeAgentInstance
  -> Definition.prepareSession() 直接准备产品 RuntimeAgentSessionPlan
  -> RuntimeAgentSession 编译 Prompt / Tool / MCP Feature / Extension
  -> 后端从该 Session 获取本轮快照，Pi Durable Harness 执行并提交
```

这里必须保持一个关键不变量：同一个产品 Session 只有 `RuntimeAgentSession` 一个能力编译和 Snapshot Provider 事实源。
Coding Agent 的 MCP freshness、Conversation、Hook 和其它产品外围生命周期只装饰该 Provider，不再创建第二套
`RuntimeCapabilityComposition`。

## 两种开箱方式

### 默认独立控制面

CLI、SDK 或测试直接调用 Composition 时，不传 `agentRuntime` 即可。Composition 会创建并拥有独立
`RuntimeAgentRuntime`，发布内置 execution-compatible Definition；每次创建 Session 时再创建 Instance，并在 `dispose()` 时释放
Session、Instance、控制面和产品 Hub。它是模块化运行方式，不会产生第二个 `RuntimeHost`。

```ts
import { createCodingAgentRuntimeComposition } from "@pi-square/coding-agent/composition";

const composition = await createCodingAgentRuntimeComposition({
  ...codingAgentPlatformOptions,
  createConversationPersistence: product.createConversationPersistence,
}, product.createBackend);

console.log(composition.agentRuntime);
// { agentId: "coding-agent" }
// Session 创建后可用 composition.readSessionAgentIdentity(sessionId) 查询完整身份。

await composition.dispose();
```

`product` 是宿主以受信目录、修订及模型流创建的受管产品实例，见 [SDK](sdk.md)。示例中的 `codingAgentPlatformOptions` 代表现有的模型、Conversation persistence、Tool environment 等必填平台端口，
不是仓库导出的对象。

这里的“独立控制面”只表示 Composition 自己拥有 `RuntimeAgentRuntime`；真正创建 Conversation Session 时，SDK、CLI
或测试仍会在外层建立一个 RuntimeHost。Composition 本身只是产品 Backend 与 Agent Instance 的装配结果，不是第二个
Session Host。

### 应用使用唯一 RuntimeHost

一个进程需要承载多个工作区或多个平级主 Agent 时，由应用组合根创建唯一 `RuntimeHost`。Backend factory 在 Host
构造期间取得 `agents`，发布 Coding Agent Definition，并把同一控制面交给工作区受管后端：

```ts
import {
  publishCodingAgentExecutionRuntimeDefinition,
} from "@pi-square/coding-agent/composition";
import { RuntimeHost, RuntimeObservationHub } from "@pi-square/runtime-core";

const applicationHub = new RuntimeObservationHub();
const host = new RuntimeHost({
  observationPort: applicationHub,
  createSessionBackend: ({ agents }) => {
    publishCodingAgentExecutionRuntimeDefinition(agents);
    return createManagedApplicationBackend({
      ...codingAgentPlatformOptions,
      agentRuntime: { runtime: agents, agentId: "coding-agent" },
      observationHub: { parent: applicationHub },
    });
  },
});

await host.createSession({ cwd, model });
await host.close(); // 统一关闭 Session、受管后端、Agent 控制面和直接拥有的根 Hub
```

`createManagedApplicationBackend()` 代表应用自己的 `RuntimeHostSessionBackend` 工厂，不是 Coding Agent 导出的隐藏 API。
注入 `runtime` 后，Registry 的发布权属于 RuntimeHost，所以不能同时传 `agentRuntime.definition` 或
`agentRuntime.source`。每个会话拥有独立 Instance。
同一工作区的多个会话可继续复用 MCP Source、工具目录和持久化基础设施；关闭一个会话不会关闭共享连接。

## 名称相似但职责不同的对象

当前代码中有几类历史上都带 `Host` 的对象，但它们不能合并为一个万能管理器：

| 对象 | 唯一职责 | 是否是多主 Agent 根 |
| --- | --- | --- |
| `RuntimeHost` | Agent Backend 准入、Conversation Session 索引、公共控制面与统一关闭 | 是 |
| `RuntimeActiveSessionHost` | 在一个产品 Session facade 内串行化 new/resume/fork，并原子切换当前 identity | 否 |
| 公共 `CodingAgentHost` | SDK 便利所有权组，批量持有和关闭多个配置彼此隔离的 Coding Agent Session | 否 |
| Durable Backend | 取得存储族写权，绑定产品，投影已提交事实并在关闭后交锁 | 否 |

公共 `CodingAgentHost` 保留名称是为了 SDK 兼容。它的每个成员允许使用不同 cwd、Storage、Tool、MCP、Extension Source
和模型资源，因此每个成员内部拥有隔离的 Composition + RuntimeHost；它不提供 Agent Registry，也不能用来安装不同
`agentId`。需要在一个进程中动态创建、替换或退役多个平级主 Agent 时，应使用 `RuntimeHost.installAgent()`。

应用按受信工作区、登记路径和原绑定修订选择受管会话，不扫描其他产品或按文件格式回退。

## 自定义 Coding Agent revision

标准 Coding Agent 的 Prompt、Tool、MCP、Plugin 和模型配置仍优先使用
`CodingAgentRuntimeCompositionOptions` 中对应的产品 Port。这些配置参与产品 Session 装配；多主 Agent 基座不认识 Profile、
MCP 配置格式或平台连接。

若需要把一组跨 Session 的变更作为 Agent revision 发布，可创建 execution-compatible Definition，并在产品资源装配完成后
变换通用 Session Definition：

```ts
import {
  createCodingAgentExecutionRuntimeDefinition,
  publishCodingAgentExecutionRuntimeDefinition,
} from "@pi-square/coding-agent/composition";

const revision2 = createCodingAgentExecutionRuntimeDefinition({
  id: "coding-agent",
  transformSessionDefinition(_context, current) {
    return {
      ...current,
      capabilities: {
        ...current.capabilities,
        instructions: [
          ...current.capabilities.instructions,
          {
            id: "company.review-policy",
            content: "Before completing a coding task, report unresolved compatibility risks.",
            priority: 50,
          },
        ],
        features: [...current.capabilities.features, companyToolFeature],
      },
    };
  },
});

publishCodingAgentExecutionRuntimeDefinition(host, {
  definition: revision2,
  source: { id: "coding-agent.builtin", revision: "2" },
});
```

`companyToolFeature` 是宿主提供的普通 Runtime Feature；Tool、MCP 和 Prompt 的完整通用写法见
[自定义 Agent 指南](../../runtime-core/docs/custom-agents.md)。外部配置仍需先做 Schema 校验和受控组件引用解析，不能把函数、
凭证或连接对象直接从配置文件反序列化。

### 更新何时生效

- 发布新 revision 后，新建 Session/Instance 取得新 revision，不需要重建 Composition；
- 已存在的 Session/Instance 继续使用它创建时固定的旧 revision；
- 已运行的 Session、在途 Turn 和 Snapshot lease 不变；
- Coding Agent 产品 facade 当前不暴露 Definition 热 rollout；要切换 execution Definition，应关闭并恢复对应 Session；
- 受管提交始终归属于原会话；独立切换时创建新的 Instance，不借用旧写权。

这个边界使 Prompt、Tool schema、handler、模型绑定和 Extension 不会在一次运行中跨代混用。

`agentRuntime.instanceId` 已移除，Composition 不再代表单一实例。调用方应从会话查询运行身份，不持久化 instanceId。
恢复历史保留 Conversation identity，但会分配新的 Instance；普通新建与恢复默认使用当前 Definition revision。
这不会改变历史格式或重放模型/工具，也不等于进程、文件或权限隔离。详见
[独立会话与受管入口](../../../docs/agent/durable-runtime/12-pi-square.md)。

## 两个 Definition 工厂不要混用

| API | 用途 |
| --- | --- |
| `createCodingAgentExecutionRuntimeDefinition()` | 生产 Definition；在 Instance 创建时获得显式 Session Plan 工厂，随后直接执行 `prepareSession()` |
| `createCodingAgentRuntimeDefinition()` | 较低层的产品 Adapter；调用者自己实现完整 Instance/Session assembler，并把 Profile 解析成普通 Instruction |

若目的是自定义一个与 Coding Agent 无关的新主 Agent，直接使用 Runtime Core 的 `defineRuntimeAgent()`；不要复用 Coding Agent
的 execution Definition，也不要把业务 Profile 下沉到基座。

## 观测与日志

RuntimeHost Agent 控制面的 `runtime.agent/lifecycle` 事件直接进入应用 Hub；每个 Coding Composition 的 Tool、MCP、Session 初始化和安全
Session 摘要先进入自己的产品子 Hub，再无损汇聚到应用 Hub。两条路径使用同一套
`RuntimeObservationRecord` identity，可由上层统一接到日志、Metrics、Trace event、JSONL 或未来 UI Adapter。

模块仍可在没有应用 Hub 时给自己的子 Hub 注册 Adapter 独立观测。统一的是安全信封、identity、路由和故障隔离，不是把
日志、原生 Span、审计与业务事件合成一种语义。

SDK Session 现在从 Composition 子 Hub 取得非所有权 Publisher，同时注入其内部 RuntimeHost 与
RuntimeActiveSessionHost。因此 workspace 准备、Session observer/listener、Session 切换清理，以及
Agent/Tool/MCP/Prompt 等产品事件都进入同一观测树；关闭 RuntimeHost 不会提前关闭 Composition Hub。没有注入上层 Hub
时仍可在 `composition.observations` 本地挂 Adapter 单独观测。高层 `createCodingAgentSession()` 可通过
`observationHub.parent/routes` 完成同样接线，不需要深度导入 Composition 实现。

Desktop 当前只把关键控制面 Observation 投影为日志：

- 成功的 revision publish/retire/remove 与 Session identity rebind；
- 所有 lifecycle failure；
- 只包含 Agent/Revision/Instance/Session identity、Source 元数据和 `category/name/code`；
- 不包含 Prompt、用户消息、Tool/MCP 参数或结果、凭证、原始错误 message/stack；
- 普通 Session create/close 成功不逐条记录，避免高频噪声。

模型失败和可重试性由受管后端及原回执决定。产品层不叠加会话重试装饰器。压缩沿用本轮绑定的产品策略，提交和取消交给原 Harness；记忆日志通过文档参与者观察本次挂接后的已提交事件，重开不重放日志写入。

Tool 整组替换由 `runtime-tools` 的 `GenerationalCodingToolCatalog` 持有代际和 lease。独立子任务使用 Pi 原生 Task；按次审批，停止和手动查询按原子任务身份处理，不在产品组合根创建第二个队列。

Session Extension 的 Definition 排序、初始化回滚、Service/Signal/Endpoint、Document Participant、continuation、迟订阅状态与
逆序释放全部由 Runtime Core 的 `SessionExtensionComposition` 持有，并通过标准 RuntimeHost Adapter 暴露控制面。仅支持本版随包插件；只有已经存在 pi-square native 合同且能满足原子注册、Turn generation 和
owned teardown 的子集才会映射。Pi TUI、近似事件以及尚无稳定所有权的 flag/provider/event-bus 明确 fail-closed。

## 生命周期与特殊说明

- 应用只调用 `RuntimeHost.close()`；Host 依次关闭 Session、拥有的 Backend、Agent 控制面和直接注入的根 Observation Port。
- 子任务不从父会话继承执行权限；未绑定策略、未获批准或撤权时拒绝。
- `agentRuntime.instanceConfiguration` 作为 `unknown` 传给 execution Definition 的 transform；transform 必须自行校验。
  标准 Definition 的 Plan 工厂与它分字段传递，不再借用 Session configuration 传一次性回调。
- 相同 `agentId` 只能由一个 Source 拥有；更新时保持 `source.id`，增加 `source.revision`。
- Definition transform 必须保留仍需使用的 `modelBindingProvider`、Session Extensions 和释放合同；完全替换返回值意味着调用者
  接管这些通用合同的正确性。
- Observation 是只读且失败隔离的。授权、重试、修改 Prompt 或阻止 Tool 必须使用 Tool Policy、Feature、Interceptor 或
  Session Extension，不能在日志 Adapter 中实现。
