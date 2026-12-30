# @pi-square/coding-agent

运行要求：Node.js 24 或更高版本。

pi-square Coding Agent 的能力、策略与稳定 API 语义层。

会话独占 Agent Instance，并支持[配置模板、会话覆盖与版本恢复](./docs/agent-configuration.md)。

本包定义 Coding Agent 的 Profile、Prompt、Mode、Todo、Memory、Knowledge、Skill、Plugin、Extension、
IM、Compaction 与工具策略。平台 Runtime 负责选择环境实现并完成最终装配。

包内的 `execution/` 按 Turn、Session、后台工作与 Sandbox 组织产品执行策略，`rpc/` 独立拥有平台无关的
协议和客户端，`theme/` 独立拥有 Theme 合同、解析和投影。`host/` 只保留迁移中的宿主接线，不再作为产品
执行逻辑的默认归档位置。

## 架构定位

```text
CLI / Desktop / IM
        |
        v
@pi-square/coding-agent       Coding Agent Feature、策略与 API 语义
        |
        +--> @pi-square/runtime-core       控制面、会话合同、事件与 Port
        +--> @pi-square/runtime-tools      工具协议与动态工具目录
        +--> @pi-square/runtime-storage    Conversation 持久化协议
        +--> @pi-square/runtime-mcp        MCP 协议、Port 与状态协调
        +--> @pi-square/runtime-knowledge  知识库能力
        +--> @pi-square/runtime-subagents  子 Agent 能力
        +--> @pi-square/runtime-telemetry  观测能力
        +--> @pi-square/ai                 模型与 Provider 协议
```

依赖方向按职责分层：应用和平台 Runtime 组合 `coding-agent` 与具体环境实现。`coding-agent` 依赖
Runtime 控制面和协议，不应选择 `runtime-node` 默认实现；`runtime-core`、协议包和 `runtime-node`
不得反向依赖 `coding-agent`。

`adapters/` 只保留合同防腐映射，产品域通过窄 Port 使用环境能力。`host/` 中的 Node 实现仅保留两类明确边界：
受管 SDK 的资源装配，以及供应用复用的 Host 适配器。会话后端和只读历史视图必须从同一受管产品实例取得，不存在零配置装配或对照执行器。
CLI、Desktop 和 Runtime Node 的最终组合根负责选择 MCP Supervisor、文件、进程、资源和配置实现。

公开 `CodingAgentHost` 是 SDK 的隔离会话所有权组，每次创建必须显式传入[受管绑定](docs/sdk.md)。真正的 Agent
Registry、Backend admission 和 Conversation Session 生命周期根只有 `runtime-core` 的 `RuntimeHost`；名称相似对象的
完整边界见[《Coding Agent 与多主 Agent 基座》](./docs/runtime-agent-base.md#名称相似但职责不同的对象)。

## 本包拥有

- 默认 Profile、Prompt、Mode 与 Feature 集合
- Todo、Memory、Knowledge、Skill、Plugin、Extension、IM 和 Compaction 规则
- 工具激活、模型可见顺序、结果投影和上下文策略
- Runtime 事件到 Coding Agent API 的语义映射
- 受管会话的产品语义与历史投影，不导入旧产品记录
- 不绑定平台实现的稳定 API 合同

## 本包不拥有

- 模型 Provider 的协议与流式响应实现，属于 `@pi-square/ai`
- 会话控制面和通用 Port 属于 `@pi-square/runtime-core`；唯一的执行与收件箱由 Pi Durable 持有
- 工具注册、Catalog、激活与绑定协议属于 `@pi-square/runtime-tools`
- `read`、`write`、`edit`、`bash` 等 Node 工具实现属于 `@pi-square/runtime-node`
- Conversation Repository 协议属于 `@pi-square/runtime-storage`，Node 文件/内存实现属于 `@pi-square/runtime-node`
- MCP 协议、Port 和通用生命周期状态机属于 `@pi-square/runtime-mcp`；Node transport、文件与 OAuth 实现属于 `@pi-square/runtime-node`
- Desktop UI、CLI 进程入口或 IM 传输协议，分别属于对应应用包
- 最终平台 Composition Root 与 Node 文件、进程、网络、锁和动态模块加载实现

平台能力必须通过 Runtime Port 注入。可移植产品域不得重新引入文件系统、进程、凭证、下载器或平台生命周期实现；
兼容 Host 的 Node 默认值只允许位于显式命名的 Host 文件，并由架构守卫保护。

工具与 MCP 的大结果投影也遵循同一边界：本包定义 Coding Agent 的截断策略，平台宿主通过
`codingToolResultPolicy` / `McpToolResultPolicy` 选择 Artifact Store。未注入时保留完整结果，不隐式写入本地文件。

Knowledge 同样按定义与实现分离：`features/knowledge` 拥有 Tool 名称、Schema、模型描述、激活元数据和结果投影；
`runtime-knowledge` 拥有知识文件、索引、查询和写入规则；最终宿主通过 `knowledgeRuntime` 注入具体实现。
未注入时该能力不可用，Composition 不读取默认目录或环境开关。

Memory 的文档规则、Tool、Prompt 快照、Journal 格式与 Rollover 策略由本包拥有，持久化只依赖
`MemoryTextStorage`。Node 宿主使用 `NodeTextFileStorage` 选择 `MEMORY.md` 与 `JOURNAL.md`；启用
Memory 但未提供 `createMemoryRolloverRuntime` 时，Session 初始化会明确失败，不存在隐式文件回退。

## 观测边界

每个 `createCodingAgentRuntimeComposition()` 都创建并拥有一个 `RuntimeObservationHub`。没有上层时它可以只接本地
Adapter 独立观测；Desktop、CLI 或 SDK 可通过 `observationHub.parent` 注入应用级 Hub，让 Tool、MCP、Session 初始化与
安全 Session 摘要原样向上汇聚。兼容的 `observationPublisher` 会通过无损 Publisher-to-Port Adapter 成为上游，不能与
`observationHub.parent` 同时提供。

创建时可用 `observationHub.routes` 注册必须捕获初始化阶段事件的本地 Adapter；创建完成后通过返回对象的
`composition.observations.attach()` 动态注册或撤销 Adapter，并用 `snapshot()` 读取局部交付健康度。该控制面不暴露
`close()`：Hub 由 Composition 在其它产品资源之后关闭，父级 Port 和 Adapter 外部资源仍由各自创建者释放。受管子任务由授权后端提供，产品组合层不再创建子会话执行器。

Observation 只承载领域所有者定义的安全事件。普通工程日志继续使用 Logger，安全审计使用独立 Audit Sink，原生 Trace
Span 继续由 Tracer 管理；宿主可以选择把安全 Observation 通过 Adapter 投影成结构化日志，但不要对同一领域事实再手工
记录第二条日志。

## 执行模型

一次模型 Turn 的稳定主干是：

```text
Host request
  -> session host
  -> runtime composition
  -> Durable Backend / Pi Inbox
  -> acquireTurn (product capabilities, model binding)
  -> Pi Durable Harness (model / tools / commit)
  -> committed events / read-only views
```

宿主必须配对传入 `createCodingAgentRuntimeComposition(options, product.createBackend)` 和 `options.createConversationPersistence = product.createConversationPersistence`。旧式 `streamFn`、手动会话锁、宿主重试及子执行器均不能用来补齐绑定。初始化失败原路释放；已占用的存储族不自动改写。
工具、提示词、Skill、Plugin、MCP 与模型策略等动态能力在 Turn admission 绑定同一个不可变 generation；
同一 Turn 的后续模型调用只观察该 Turn 自己产生的消息、工具结果与局部激活状态，不重新读取外部最新目录。
运行时注册或移除能力不会要求重建整个 Session，也不会改变已经开始的 Turn；新状态从下一 Turn 生效。

`read`、`write`、`edit`、`bash`、`shell`、`task_output`、`task_stop` 由会话执行宿主独占。插件可以按原策略激活或禁用它们，但插件、Extension、SDK 或会话私有工具的同名定义不会接管执行，宿主不可用时也不例外。自定义工具需使用独立名称，写入应通过已授权的文件能力提交。会话写许可只适用于本次授权的文件对象；同名文件被替换后需重新确认。

命令工具的 `bash` / `shell` 是同一个平台槽。关闭后台任务时，显式后台请求会被拒绝，未指定超时的命令也不再转后台。独立授权的受管审阅子任务不继承父会话文件、命令、工具或审批。硬撤销会中止原绑定启动的在途命令和后台任务；一般目录刷新不等于撤权。SDK 不授权直接 Bash；本机执行器不接受 SSH 项目。

## 多主 Agent 基座接入

生产 `createCodingAgentRuntimeComposition()` 已通过 `RuntimeHost.agents` 创建真正的 Coding Agent
Definition/Instance/Session：独立模式自建模块化 Agent 控制面，Desktop 由唯一 RuntimeHost 向多个工作区 Composition
共享 Registry；每个活动会话创建独立 Instance，在创建时固定不可变 revision。Composition 只复用工作区基础设施，
不再提前创建或固定实例。产品资源先装配成通用 Session Definition，再由 Runtime Agent Session 唯一编译
Prompt、Tool、MCP 与 Extension；会话恢复须重新核验受管身份。

`composition.agentRuntime` 只返回 `agentId`；活动会话的 `instanceId` 和 `revisionId` 通过
`composition.readSessionAgentIdentity(sessionId)` 查询。关闭会话释放自己的 Instance，恢复历史时创建新 Instance；
同一活动会话的多个 Turn 保持实例身份，动态能力仍在 Turn admission 绑定 generation。

完整链路、唯一 Host、动态 revision、自定义 Tool/Prompt、观测与生命周期示例见
[《Coding Agent 与多主 Agent 基座》](./docs/runtime-agent-base.md)。通用自定义主 Agent 见
[Runtime Core 自定义 Agent 指南](../runtime-core/docs/custom-agents.md)。

## 公开入口

包根仅保留稳定 Extension API。其他能力使用显式子路径：

- `@pi-square/coding-agent/composition`：Coding Agent Feature、策略组合、生产
  `createCodingAgentExecutionRuntimeDefinition()` 与低层 `createCodingAgentRuntimeDefinition()` Adapter；平台实现由宿主
  注入。Definition Adapter 在产品层把 Prompt Profile 消解为普通 Instruction，Tool、MCP、模型和 Session Extension 由
  完整 Session assembler 提供，Runtime Registry 不接收 Profile 字段
- `@pi-square/coding-agent/composition` 还导出 `createKnowledgeProcessingTools(todoItems, runtime)`。每批单独创建，返回 `todo`（`scene` 锁定）、`kb_write_page` 和 `kb_list_available_tags`。Worker 传 `undefined` 只取声明并调用 `validateInput`，三者都不可执行；Host 传入 `CodingAgentKnowledgeRuntime` 后，`execute` 也按原 TypeBox Schema 拒绝类型不符和额外字段。模型参数校验不替代 Host 对来源、写权限和操作收据的核验。
  受管文本批次的 Host 和 Worker 共用 `CODING_AGENT_KNOWLEDGE_TEXT_GUIDE`，读取由 Host 另外提供 `kb_read_source`，只接受提示中指定的绝对路径。未产页不得报告成功。未绑定不得回退旧加工工厂。
- `@pi-square/coding-agent/model-context`：工作区事实等产品上下文规则；文件访问由宿主注入
- `@pi-square/coding-agent/bootstrap`：平台无关的启动编排；Settings、Auth、Model 与 Resource 实现由宿主注入
- `@pi-square/coding-agent/runtime`：Runtime 产品入口
- `@pi-square/coding-agent/sdk`：嵌入式会话 API
- `@pi-square/coding-agent/rpc`：平台无关的 RPC Frame、命令分发、桥接和会话能力合同；传输、进程退出与请求 ID
  由宿主注入。CLI 的 Node JSONL 适配位于 `@pi-square/cli-host`，不属于协议核心
- `@pi-square/coding-agent/extensions`：扩展合同
- `@pi-square/coding-agent/host`：Node Tool Host 兼容入口，不得作为新产品能力依赖
- `@pi-square/coding-agent/resources`：Skill、提示词等资源入口。`captureStaticSkillPrompt(skill)` 只接受产品已选定、已物化的单份 Skill，返回只读 `{ name, injection }`，不做发现或授权。空正文、声明错名、解析失败或带 Hook 的文档均拒绝，不回退普通文字。`captureSkillPrompt(skill)` 复用同一校验和正文投影，另返回该版原始 Hook `contribution`（无声明时为 `undefined`）；它不执行或批准任何 Hook。宿主必须显式处理贡献，不支持时拒绝。
- `@pi-square/coding-agent/model-context`：`CodingAgentPromptRequestAdapter` 将显式资源引用交给绑定的解析器；`skill_expansion` 只对模型可见，不改写用户消息。受管装配仍须校验所选资源及版本。
- `@pi-square/coding-agent/hooks` 的 `wrapRuntimeToolsWithEcosystemHooks` 复用产品拦截链，接受前置、后置、失败及附加上下文四个方法。可选的 `ToolPolicy` 仅用于改参后的再次校验，不能替代宿主对最终目标与参数的审批。
- `captureSkillPrompt` also returns the trimmed `body` without location, header or frontmatter. `selectSkillTools` matches that body against the supplied built-in names. `createTurnToolDisclosure` in `@pi-square/coding-agent/model-context` returns the index instructions, a search tool and a frame composer for a fixed, preselected catalog. Create one per turn. `createManagedToolDisclosure` keeps a turn-local ledger for a single plugin or MCP catalog. Its `project(hidden)` returns the current index and listed definitions, grouping by source type without adding owner names. A search cannot preload hidden names. Loading does not execute a tool, grant permission, or change the regular session activation ledger.
- `@pi-square/coding-agent/settings`：设置入口

会话分片使用 `bootstrap` 的 `codingAgentSessionShardPath`。不再导出旧绝对路径分片函数或历史会话子路径，不探测旧分片；原有 pi-square 便携分片路径不变。

应用不得深度导入 `src/` 或未导出的内部文件。新增公开入口前，应先确认它是跨包稳定合同，
而不是某个组合实现的便利函数。

`@pi-square/coding-agent/config` 保留为历史 Node 配置门面。产品常量位于无副作用的内部 `identity.ts`，
Node 包目录探测、环境目录解析和 manifest 读取位于 `host/node-config.ts`；产品域不得直接导入配置门面。

## 功能兼容原则

本次重写是架构重写，不是功能重写：

- 只验收受管会话和随包插件；不保留旧内核、旁挂输入队列或对照执行器
- 不以兼容转发器、双执行路径或回退到旧会话对象掩盖缺失实现
- 工具 Schema、描述、输出、错误、副作用和路径语义必须由合同测试保护
- CLI、Desktop 和 IM 必须通过同一新架构完成真实会话流程

重写目标与不可变约束见
[docs/agent/coding-agent/05-greenfield-rewrite/08-implementation-log/REWRITE-CHARTER.md](../../docs/agent/coding-agent/05-greenfield-rewrite/08-implementation-log/REWRITE-CHARTER.md)。

## 受管项目控制

`@pi-square/coding-agent/plugin-runtime` 导出 `applySystemPromptOperations` 和 `SystemPromptDraft`，让宿主在隔离的插件草稿中复用与产品相同的顺序和冲突规则。该函数返回新草稿，不负责授予权限。宿主须先核验来源、作用域与目标块，再检查输出预算和提交凭据。

`projectControlContract(children, planMode)` 由两端按已核验族版本选择；`planMode` 表示可使用计划功能，不是当前开关状态。新项目的 v4 控制面在 v2/v3 基础上增加异步 Plan 读写与观察，原 `CodingAgentPlanModeRuntime` 仍是唯一状态源。切换等待快照提交，挂起审批不得在面板外切换。`planModeVisibility: "project-read"` 仅用于已登记项目文件读取的模型可见性，不替代逐次执行授权。

产品组合根通过 `bindCodingAgentProjectControls` 复用原 Todo、Goal 服务、工具和快照参与者。任务清单通过原工具与读取、清除端点共用单一状态；显式清除等待提交。独立宿主仅把已授权端点与观察声明交给私有连接，不从端点字符串反射调用。创建或手动恢复目标在快照提交后才能取得本次内部启动身份。冷重开、分叉和编辑跳回历史活动目标时只恢复暂停的进度；不能从旧快照取得续跑权限。内部输入已有模型正文，不叠加旧无输入 Continue 的触发器；每次自然停止复核进展与预算。未启用此范围的原会话不改变同步调用语义。见[内部输入决策](../../docs/adr/durable-agent-host-core.md)。

`@pi-square/coding-agent/session-extensions` 的 `CODING_AGENT_PROJECT_CONTROLS` 保留 v2。另行授权子代理的项目使用 `CODING_AGENT_CHILD_PROJECT_CONTROLS`（`project-controls-v7-children`，带计划功能使用 `project-controls-v7-plan-children`），控制端与 Worker 必须配套升级。执行者向 `bindCodingAgentProjectControls(host, children)` 提供当前分支视图 `read()`、单项中止 `stop(ids)` 和手动查询 `result(id)`。`settled()` 报告包括隐藏任务在内的全部任务是否结束。缺少该报告、报告为否或可见项仍在运行时不能交锁；空列表不算终态证明。

读取与 `childObservation()` 复用原子代理令牌，重开时明确回放空列表；`agentType` 按批准结果区分 `reviewer`、`analyst` 和 `planner`。状态仅含摘要及已知用量等，不传结果正文或会话文件。`usage` 来自原生助手回执，空计数不是结算证明。`resultCount` 只计已成功的轮次，追加失败仍可读取前一次成功结果。只对 `manualResult: true` 的任务经 `CODING_AGENT_SUBAGENT_RESULT` 和 `{ target }` 查询正文。父轮停止不级联中止子任务，关闭会话由执行者负责。

## 独立宿主的命令准备

`@pi-square/coding-agent/host` 的 `prepareCodingAgentSandboxCommand` 复用 S1 守卫，要求宿主注入受信平台工具集。按最终工作目录、命令和 1–45 秒前台超时逐次确认，许可不可重复使用。启动前检查撤权；启动后使用本次执行的信号，不受审批时钟影响。它不负责平台初始化、网络隔离或物理收据。共存版要求独立的 Windows 隔离证明，见[受管授权决策](../../docs/adr/durable-turn-authorization.md)。

受管后台命令的状态由本机控制端通过原 `tasks.changed` 观察发布，只有 `manualOutput: true` 的已知终态可经 `CODING_AGENT_BACKGROUND_TASK_OUTPUT` 按任务 ID 手动取回。观察不带命令输出或日志路径，`unconfirmed` 不可当作已停止。此入口不注册通用后台服务、不向模型注入消息，也不授予 Worker 查询能力。

## 开发验证

从仓库根目录运行：

```bash
pnpm run check:quick
pnpm run test:pkg coding-agent
pnpm run check
```

跨宿主会话验证使用仓库提供的 Agent Host 验证脚本。不要通过新增旧执行入口来修复宿主差异。

### Windows 隔离长稳（仅手动运行）

使用 Node 24、PowerShell 7 和已构建的工作区依赖，至少保留 16 GiB 可用空间。从仓库根执行，每组约八小时，输出文件须不存在。可在两个终端分别启动，注明同时运行的其他负载。不要将临时会话目录提交到 Git。

```bash
node --import tsx packages/coding-agent/test/durable-backend/endurance.ts fixed fixed.ndjson
node --import tsx packages/coding-agent/test/durable-backend/endurance.ts growing growing.ndjson
```

保留两条采样命令各自的退出状态。两者均正常退出后，分别对原始文件运行[离线审计](test/durable-backend/endurance-audit.ts)，不得截取窗口或拼接中断前后的样本。审计只核验文件内的时序、计数、资源和子进程退出，不能替代控制命令退出证据。

```bash
node --import tsx packages/coding-agent/test/durable-backend/endurance-audit.ts fixed fixed.ndjson
node --import tsx packages/coding-agent/test/durable-backend/endurance-audit.ts growing growing.ndjson
```

[夹具](test/durable-backend/endurance.ts)只使用合成模型，控制端、Host、Worker 不主动换代或强制 GC。每分钟依次重开 100 个会话，固定组重复原键，增长组每圈提交新键。每圈记录调用数、主库字节、三进程私有内存、工作集、句柄、装配及提交分位数。沿用原门槛：总私有内存不超过 1.5 GiB，预热 30 分钟后句柄净增不超过 16；从第 180 分钟起按整点比较前两个完整小时的私有内存最近秩中位数，增长不超过 32 MiB。每组需 481 个采样点、48100 次操作、固定组 100 或增长组 48100 次请求、末行两子进程退出码均为 0、总时长至少 28800 秒且命令成功退出。短测只验证门槛和进程接线，不替代长稳。跨平台门槛与完整放行条件见 [G0 验收](../../docs/agent/durable-runtime/13-g0-acceptance.md)。

## License

MIT
