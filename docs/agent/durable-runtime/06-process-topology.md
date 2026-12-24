# S5 · 全面多进程化：拆开控制、执行和系统能力

[总计划](README.md) · 依赖：[产品兼容](04-product-compatibility.md)、[进程协议](05-operation-protocol.md) · 配合：[存储交接](07-session-migration.md)

多进程完成的判断依据是故障能否隔离、运行资源能否回收、写者能否安全交接，而非进程数量。现有 [Desktop 共享 Runtime](../../../apps/desktop/src/main/runtime.ts) 不等于独立 Agent 服务。本阶段不要求退出桌面应用后默认常驻，也不引入新编程语言。

## 目标进程与数量

| 进程或角色 | 初始部署 | 职责与例外 |
| --- | --- | --- |
| Renderer | 沿用窗口进程 | 展示、输入、确认、原有可信 UI 插件；不持有调度器或执行库写锁 |
| 控制进程 | Desktop Main 或 CLI 父进程各自装配 | RuntimeHost、会话路由、监督和交互；Electron 专属 API 留在此处。IM、定时和批量入口使用同一准入路径，不各开一套 Kernel |
| Host Core | 每个宿主实例一个独立受管进程起步 | 权限、真实操作、资源配额、网络与凭据代理。操作可跨 Worker 重启；不能假设能跨 Host 或整机重启 |
| Agent Worker | 有界进程池，起步一个，按存储族粘性分配 | 在 Worker 内运行 Pi、后端和受信策略；控制端仅持有 Session Ports 代理。单存储不跨 Worker 并行写 |
| 扩展和工具进程 | 按信任域和生命周期按需启动 | 插件服务、外部 MCP、Shell 和长任务由 Host 监督。既有 Renderer 工具走受限桥；需要窗口的能力不能假装无头可用 |

不把每个 Turn、Tool 或子代理都拆成独立进程。语言层的禁止导入不是系统沙箱；Worker 最小化继承环境和文件句柄，拒绝未经授权的资源访问。现有高权限插件的信任前提必须显式保留，任何改变另作安全评审。

## 5A–5D 交付次序

1. **先拆 Host。** 保留当前执行进程，替换 S1 的回环能力为 S4 的 IPC。验证本地、SSH、沙箱、后台进程和模型网络。不能把 `AbortSignal`、函数、SSH 连接或凭据对象直接序列化。
2. **再拆 Worker。** 控制进程保留公共会话句柄和配置版本。平台将可信产品代码随 Worker 打包，按描述重建版本，外部句柄使用代理。把观察、命令和历史读取同时切到新端，禁止主进程留有同库可写备用实例。
3. **收敛扩展宿主。** 保持 [Renderer 就绪与重载合同](../../../apps/desktop/src/main/plugins/plugin-tool-renderer-host-lifecycle.ts)。每次调用绑定插件代次、会话、参数和超时；页面失效立即退休旧 handler。仅将无需 DOM 的受管服务移出主进程。主进程专属能力以窄接口代理，保留明确例外清单。
4. **覆盖所有宿主。** Desktop、CLI 分别验证开发包和安装制品；移动端、IM 经现有入口验证事件与审批，SSH 验证断连后原操作归属。无头模式不装配 Electron，缺失 UI 的请求必须等待可用交互端或返回能力不可用。

## 启停与监督

- 启动：控制进程建立私有通道 → Host 握手并恢复操作索引 → Worker 握手报告可用版本 → 认领存储写锁 → 校验资源绑定 → 允许调度。就绪前拒绝写请求；启动失败按反序释放。
- 重启：每个角色同一时间只允许一次重启，有限次数、退避、熔断。旧进程退出与锁释放须有证据；超时或心跳失联不等于写者死亡。代次变更废弃旧 RPC，未决操作按 [S4](05-operation-protocol.md) 对账。
- 正常退出：暂停准入 → 退休交互、明确可保留与需取消操作 → 等待提交与订阅收尾 → 关闭 Worker 存储并交还租约 → 清理 Host 资源 → 退出控制进程。超时走故障恢复，不伪造正常收尾。

## 必须在真实子进程上验证

| 故障 | 期望 |
| --- | --- |
| UI 刷新、插件挂起 | 非 UI 工作继续；重连先取快照，旧页面批准和回调失效 |
| Worker 被杀 | Host 不重复启动操作；无第二写者；已提交内容可见，按策略恢复或明确中断 |
| Host 被杀 | Worker 不得改走本地直接执行；阻止新副作用，已启动操作按可信证据对账 |
| 主进程退出、两实例争用 | 子进程受管退出或按明确移交协议存活；第二实例无法抢写 |
| 版本不匹配、IPC 阻塞、连续崩溃 | 进入可诊断降级；队列与内存有界、取消可送达、无重启风暴 |

[S0 实测](09-baseline-evidence.md) 中，Electron 45.7.0 的 Node 模式、未打包的独立 Main 与 `utilityProcess` 均可完成 SQLite 建库及离线读取，但 [Desktop 主构建](../../../apps/desktop/vite.main.config.ts) 为兼容 undici 显式替换了 `node:sqlite`。Worker 必须以独立构建入口保留真实内置模块，不能照搬 Main 别名，也不因 Node 模式通过就删除原替身。安装制品中必须在实际 Worker 完成建库、关闭、重开及读回。

按[本次验收范围](README.md#本次验收范围)执行 Windows 构建与安装烟测：子进程入口、SQLite、资源路径、打包、启动握手、异常退出和升级后旧进程识别。出现泄漏或权限回退时停止新分配，回收本批进程；仅在完成写者交接后回退到同格式的已验证版本。

## M3 隔离实施与实测（2026-12-21）

**边界：显式嵌入已通过本机验证，生产多进程未放行。** 以 `6fa331c` 为 M2 对照，`376ae55` 是单族实现，`a4f4257` 是本轮收尾前的证据基线。版本、性能和门禁见[验收记录](10-m3-evidence.md)。原 Kernel 默认选择与插件 SDK 不变。CLI 离线安装和 Desktop 暂存烟测不等同于全部生产宿主验收。

### 进程与数据流

- [监督器](../../../packages/runtime-node/src/durable-supervisor/index.ts)只接受受信绝对入口，最小环境、空 `execArgv`、独占 fork IPC；先 Host 后 Worker。一个受信工作区和主体共享一对进程，最多同时绑定 32 个会话，容量用尽直接拒绝。旧进程必须收到 `exit` 或确定没有创建 PID。断连、心跳超时、发出 kill 均不算交锁。默认三次显式重启，100 ms 指数退避、封顶 30 s；同角色请求合并，不重放命令。Host 失联同时退休 Worker。
- [进程连接](../../../packages/runtime-node/src/durable-session/processes.ts)沿用 S4 握手、截止时间、方向和授权。先绑定 Host 的 Worker 代次再允许打开。父进程只中继配对的能力帧，不解析物理执行结果；Worker 经原 `createDurableSessionBackend` 装配，仍由 Pi 调度。会话身份、工作区、主体和绑定修订不来自模型。Host 持有模型凭证、S1 系统能力及 S4 操作收据；[模型代理](../../../packages/runtime-node/src/durable-session/model.ts)只传目录键、上下文及受限选项，禁止 Worker 指定端点、凭证和重试策略。
- [控制端](../../../packages/runtime-node/src/durable-session/control.ts)与 [Worker](../../../packages/runtime-node/src/durable-session/worker.ts)透传提示、排队、重提、继续、取消、队列命令、改名、模型选择、分支和历史。同步读使用 Worker 提供的可重建视图，不取得同库写者。事件与命令共用提交水位；丢失提交需要重订，按原 Entry 和 Turn 在新视图中补交，不按增量猜消息。保留最近两轮有界边界和提交引用，不缓存可执行消息。过旧的观察缺口要求重新打开，不能把终态静默丢掉后报成功。
- `session.view`、`model.event`、`model.context`、`session.cancelWait` 和[自动挂接、释放请求](10-m3-evidence.md#共享监督口高周转)使用有序通道的单调数据序号；不淘汰或清空物理操作去重表。普通请求 64 槽，等待撤销单独计数，查询与控制有保留槽。等待取消与中止实际轮次不同；重订期间中止仍可发送。命令等待 30 分钟不代表外部效果的终止期限。`reconcile` 只交给原 Backend 控制口：未知不接受确认，可信终态也须原 ID 和状态一致；确认不覆盖已中断的历史、不解除 Inbox 冻结。

### 已验证的故障窗口

| 场景 | 结果与证据 |
| --- | --- |
| 争写、启动、排空、父进程消失 | [真实子进程监督](../../../packages/runtime-node/test/durable-supervisor.test.ts)：版本和代次不兼容、无响应、阻塞退出、强退、重启冲突及熔断。Windows 父 IPC 断开能走清理；硬杀父进程只证明两 PID 消失和 SQLite 写权可重取，不保证 JS 清理回调。 |
| Worker 持久挂起后强退 | [三进程流程](../../../packages/coding-agent/test/durable-backend/processes.test.ts)：带附件，产品门 → 审批 → Host S1 沙箱读取 → 原 Task 挂起。替换源文件后杀 Worker，重开从原操作返回旧内容，只有一次审批、一次物理启动、一条工具结果；拒绝审批时零启动。 |
| Host 被杀 | 新代可看中断历史，按原键查询为 `unknown`，拒绝继续和新输入。受控外部终态到达，错误 ID、错误状态仍拒绝；核实成功且明确确认后，下一输入仍排队，显式恢复才请求模型。 |
| 重复、背压与换代 | [私有协议回归](../../../packages/runtime-node/test/durable-session.test.ts)及上述三进程流程：4100 帧、满载后 63 个等待撤销与活动轮中止、64 个等待与释放、31 秒续跑、静默模型撤权、128 个增量后完整正文和终态，旧 scoped view 不得关闭重开后的实例。 |
| 构建与制品 | [CLI 独立编译](../../../apps/cli-host/scripts/compile-standalone.mjs)打包 Worker、Host、自检入口；[Desktop 暂存](../../../apps/desktop/scripts/durable-package.mjs)复用，Main 别名不变。npm 离线安装与 Electron 45.7.0 暂存目录各验证正常重开、强杀持锁 Worker 后重开、四条消息及 Host 收据。 |

### `a4f4257` 后的受控接入

- [会话多路复用](../../../packages/runtime-node/src/durable-session/channel.ts)：监督口与业务口隔离。控制端单调分配绑定序号，三端独立认领授权；业务口分开核账、观察和回收。不能通过接收数据帧创建槽。原进程重开同一 ID 使用新绑定，失败释放允许重试。控制端初次取完整视图，重复读取只复用已经核对的不可变前缀；没有引入消费队列。一个 Worker 失联时其所有族都必须重新认领。
- [Desktop](../../../apps/desktop/src/main/agent-runtime/durable-project.ts) 在注册项目接受显式装配，冻结新建目标，复核工作区、主体、Agent、模式和修订。新建时撤权不能降级 Kernel。审批绑定当前主文档，换页后旧裁决无效；未接入时保持原路由。[CLI](../../../apps/cli-host/src/durable/cli-runtime.ts) 只接受受信嵌入者提供的普通 RPC、显式 sandbox 与可信入口，不接受新的用户开关。显式绑定不支持的扩展、模型和工具覆盖直接拒绝。
- [Host 审批](../../../packages/runtime-node/src/durable-session/approval.ts) 先确认接单，再核实最终裁决。撤销原请求的迟到批准不产生写入。Pi 已中止且按原键收到 `cancelled` 时保留会话供核账，不清除操作引用，不自动恢复暂停的 Inbox。状态未知时照旧隔离。
- [真实流程](../../../packages/coding-agent/test/durable-backend/processes.test.ts)验证 20 族并发、独立取消、错误根目录、换代和重试关闭；受控目标经过 S1 读写、前后台 Node 子进程、stdio MCP 和本机 HTTP Responses 流。演练使用固定目标，不允许用模型文本替换可执行程序。不能把测试入口视为生产产品绑定。

### Windows 实机补验

- 真实 Electron 的 [会话订阅与附着](../../../apps/desktop/src/main/conversations/session-hydration.ts)按已注册端点回放。没有本地产品扩展的受管族仍回放核心工具状态，并沿用创建时解析的场景与工作模式。已实现端点报错时释放订阅并向上报错；不以空结果伪造命令成功。
- [授权页](../../../apps/desktop/src/main/conversations/sandbox-authorization-page.ts)只认成功装载的主文档。实机 `did-finish-load` 到达时 `isLoadingMainFrame()` 仍可能为真；`did-stop-loading` 可补齐该文档的绑定，不能单独使失败、崩溃或退休页面获得授权。实机换页使在途批准失效；原 ID、收据和沙盒约束不变。
- 该次受信实验仅在隔离验证实例临时装配，不为正式版引入执行开关。受管 UI、默认 Kernel 的跨代 Canary、模型通道与 Windows 制品是四项不同的证据，见[分项记录](10-m3-evidence.md#windows-实机复验)。

### 受管模型网络补验

[受管预检](../../dev/tengen-debug.md#独立-host-的受管模型验证)使用单独编译的 [Host](../../../apps/cli-host/src/durable/managed-host.ts) 与 [Worker](../../../apps/cli-host/src/durable/managed-worker.ts)。Desktop 从本地保险库取密，按代次通过 [Host 独占输入](../../../packages/runtime-node/src/durable-supervisor/host-input.ts)交付。Worker 用原 Pi Backend 和无工具的文本产品快照；真实流结束后重启 Worker，按原路径核对历史和重提结果。窗口、默认 Kernel 与发布制品不增加切换开关。[实测与限制](10-m3-evidence.md#独立-host-模型实测)。

### 多轮文本与单租约撤权

`7596ab6` 之后，[受信 CLI 普通 RPC](../../../apps/cli-host/src/durable/cli-runtime.ts)可装配独立编译的多轮文本 Host 和 Worker。两个会话共用同一对进程，一族撤权时停止该模型流并切断业务口；监督口仍持有释放责任，另一族可以继续。控制端和两个子进程核对冻结的族集合，Worker 不接收模型端点和凭证。新建预留、离线摘要与交锁分开验证。见[多轮 RPC 复验](10-m3-evidence.md#多轮-rpc-复验)。

### 固定池和消费入口复验

[受管桌面装配](../../../apps/desktop/src/main/agent-runtime/managed-project.ts)复用 CLI 的轻量绑定导出，不把 CLI 命令、Pi 或可写 SQLite 引入 Desktop 组合根。进程按存储族固定到一个槽，`workerCount` 为 1–8，默认 1。单 Worker 的旧共享重启预算保持不变；多槽独立退避和熔断，Host 退出时退休全池。槽异常不自动换槽重放，原写者退出或交锁必须有独立证据。`workerInput` 和 `hostInput` 分别交付受信快照和网络授权；原始请求不能传任意环境变量。

[双轮和故障实测](10-m3-evidence.md#桌面双轮与进程池)包括 Desktop 双轮、受限文件读、Batch 专属文本、IM JSONL 的真实状态/中止和镜像观察。批次禁止后台工具和未经绑定的模型；专属 Host、Worker 从已核验的工作区派生 `.tmp`。控制端的压缩状态由 Worker 返回，只有读能力，不新增压缩命令。权限失效不能把指定族交还给 Kernel。

### 受管文件组合

`3c4a868` 之后，普通受管项目可按需同时绑定读取与新建，专属 Batch 可只绑定新建。Worker 从同一工具表生成产品声明、参数策略和受管操作映射；[Host 文件入口](../../../apps/cli-host/src/durable/managed-files.ts)独占路径、能力执行和收据。读取在审批前固定原修订；新建使用独立 `file.write` 审批，最终按原内容摘要和工作区身份独占发布。工具只接受受限文本，不接受路径、脚本或覆盖指令。

[受管产物复验](10-m3-evidence.md#受管项目读写与批次产物)使用本地模型回环。当 Batch 配置了产物模式且显式绑定新建时，必须既有本次输入创建成功的工具结果，又有匹配模式的受信顶层文件。无文本继续可以沿用同一输入已提交的结果，普通新消息不能借用。没有处理器不能自动批准。普通任务的产物校验不变。

[静态 Skill 与失败轮](10-m3-evidence.md#受管批次与历史首屏)：专属 Batch 首发前核对项目选择，Worker 按原产品输入准备器展开。匿名输入材料总计不超过 64 KiB。失败后显式继续复用原引用，不再运行准备 Hook；撤销选择、同名换版或新模型不能接管。无文本继续按提交事件的 Turn ID 结算，中止仍为暂停。

[多产物](10-m3-evidence.md#批次多产物)仅适用于独占任务。宿主验证最多八个互斥文件名，在父进程保留审批和验收映射，文件名经 Host 私有输入交付，Worker 只收到有序目标摘要。每个目标使用独立编号工具和原 S4 操作键；冷继续时只认领当前输入范围内已提交成功的工具结果。受管批次没有绑定目标时不能回落为普通目录验收。

[源材料](10-m3-evidence.md#批次源材料)从 `batchSessionBinding(task)` 的 `sourcePath` 取得独立只读根。受信装配显式提供 `batch.source: { file, provision }` 或[有序清单](10-m3-evidence.md#批次多份源材料) `{ files, provision }`，另需 `readApproval`。不得与普通 `projectRead` 混用。源目录与任务目录、会话目录分别不得重合或互相包含。每次只批准一个目标，Host 在批准前复核目录身份并固定文件修订，不允许按工作区同名文件回退。读取与新建各自使用原操作及授权，不因批准读取授予写入权限。

[多任务隔离](10-m3-evidence.md#批次多任务隔离)沿用原项目并发槽和等待队列。`BatchTaskService` 在入队前按任务解析整批路由。首次新建只使用受信会话父目录或与任务 ID 完全一致的直接子目录。中止由占用槽的原实例执行，不查新路由；清理另行查权。

[独占进程回收](10-m3-evidence.md#批次进程回收)：`getRuntime(task)` 返回实例时仍由装配方持有，不擅自关闭。显式返回 `{ createDedicated }` 时只允许专属子目录，获得槽后工厂创建新实例，停止与结算后等待关闭再释放槽。关闭失败保留原实例，不把已完成的业务改写成失败；停止项目或退出时重试清理。工厂由受信装配提供，禁止返回共享宿主，每次冷恢复都要使用原授权和收据库，不得再次开通。

[移动镜像中途接入](10-m3-evidence.md#移动镜像中途接入)通过可读目录与运行中路径核实原会话 ID，旁观不需要重建产品配置，也不获得重开、发送或批准沙盒操作的权限。最后一个连接断开时释放订阅，旧镜像不能接收迟到目录和创建结果。[两端原有打开顺序](10-m3-evidence.md#移动查看与终态交付)下，受管 `session.open` 仅复核目录与读取权，`session.history` 经原写者或授权副本取回历史。未运行时不开写者；有在途轮次才旁观，终态交付后退订。发送和配置仍要求交互式准入，原 JSONL 仍经原入口附着。[历史和工具正文交付](10-m3-evidence.md#移动镜像迟到回执)必须属于原镜像句柄，受管会话另查活动项目、原目录 ID 与用户读取权。已结束的轮次不再返回中止成功。

[手机断连与桌面审批](10-m3-evidence.md#手机断连与桌面审批)使用内存设备链路与真实 Host / Worker；[远程任务归属与退出证据](10-m3-evidence.md#远程任务归属与退出证据)使用独立请求进程、Host 收据与模拟远程执行器。两者不赋予新的生产权限。

[移动连续回看](10-m3-evidence.md#移动连续回看)：受管镜像的显式 `before` 翻页可复用最多 128 条的授权尾窗。只有普通消息、稳定唯一游标和足够的前缀才能证明与完整转录等价。成功读取但证据不足时走原授权全读；读取失败不能降级重试。未修改手机协议或首次挂接视图。

### 原页面作业

[独立 Host 和原插件](10-m3-evidence.md#独立-host-和原插件)限定一个已绑定的页面作业。Host 保有物理收据，Worker 只用原操作键启动、订阅和核账。主进程通过[页面绑定](../../../apps/desktop/src/main/agent-runtime/durable-page-operation.ts)固定参数、原 Turn、激活和页面；只接受 Host 的 `operation.present` 与 `operation.inspect`，不从 IPC 接收任意调用参数。原页面批准与 Host 受理缺一不可。硬撤权或换页后，即使物理收据已落盘也不能据此交付正文。Worker 单独换代不要求重发物理操作。此为显式装配，不代表无头插件、外部任务停止或日常产品路由已经支持。

### 大上下文与事件

[实测与限制](10-m3-evidence.md#模型上下文与长回复)。Worker 将超过 120 KiB 的上下文冻结为 UTF-8，单次最多 4 MiB，每个共享 Worker 传输实例与 Host 进程分别限制 16 MiB 在途上下文缓冲。Host 在原连接逐页读取，校验摘要、JSON、模型及授权后才领取凭证。撤销不等迟到页，也不触发新的业务请求。

Host → Worker 的 `model.event` 和 Worker → 控制端的订阅事件可按 48 KiB 原始字节拆页。单个逻辑事件含信封最多 4 MiB；订阅窗口仍为 1–32 项，未确认事件额外限制 16 MiB。只传完整事件，不以分片重放或结算模型调用。与[协议](05-operation-protocol.md)配套，低版本入口不能混用。

[单条长输入与队列](10-m3-evidence.md#单条长输入与队列)：控制端同步发送完整提示词的分片，Worker 收齐并核验后再进入原准入流程。等待、排队和重提使用同一传输合同。受管文本 Worker 为待发队列设置 3 MiB 预算，在原 Inbox 事务中校验，为队列事件和撤回、清空回执留出空间。不改变产品可接收的输入类型或模型上下文限制。

### IM 进程池

[嵌入网关](../../../apps/im-gateway/internal/hostclient/pool.go)的本机 RPC 子进程池与受管 Worker 池不同。嵌入模式仍为单槽、空闲关闭；已知会话路径可复用，首条空路径代表单独的新会话。启动前预留容量，关闭返回才归还。满槽时沿用忙错误，不排队补发用户消息。`Stats` 只列已发布的会话，不作为交锁证明。见[交接验证](10-m3-evidence.md#im-进程池交接)。

### 受管单轮授权与固定交互配置

[单轮决策](../../adr/durable-turn-authorization.md)保留原 Kernel 默认选择。受信主进程可向 `createManagedDesktopProject` 注入 `automation`，按任务、运行记录、触发方式与固定模型返回已授权的族、完全访问策略、硬撤权信号和可选预选新建文件。只有 Scheduler 持有本次进程内提交信号，重放公开记录和相同正文也不成立。Worker 在 Pi 事务内领取，Host 回查同一挂接，普通队列项另取产品租约。仅文本与预选新建动作，不包含完全访问下任意命令。

`interactiveTextFamilies` 是独立的交互白名单，签发后不能通过修改原集合增权；受原会话族租约约束。仅支持已有本机项目 `work` 文本会话，未获授权的 `interactive` 打开仍按原产品配置检查；不能凭旁观订阅、定时任务或历史路径获得权限。手机发送时经原会话服务重开，默认文件仍需桌面逐项审批。不开启完整后台任务和自定义 Agent。见[本轮实测](10-m3-evidence.md#单轮授权与手机主动发起)。

受信装配可另行提供 `interactiveSkills(family)`，返回当前已启用且已物化的 Skill 集。仅明确的结构化引用可在单轮准入时按原槽领取其中一项，不按用户提供的路径读盘。Worker 按版本摘要固定本轮材料，普通输入另行绑定。该能力不包含行内软引用自动展开、工具动态授权、历史未决轮重新绑定或生产资源装配。见[交互 Skill 复验](10-m3-evidence.md#交互-skill-单轮材料)。

[受管提交 Hook](10-m3-evidence.md#交互提交-hook)：默认仍拒绝带 Hook 的材料。受信宿主独立预选一个同步输入程序时，控制端核对整份 Skill 和准确声明，Host 通过私有启动管道取得程序，Worker 只绑定版本。原输入提交后、首次模型帧之前，Host 依据原工作区、挂接及提示摘要启动一次物理操作。审批文件仍走原请求。操作库只保存状态；未决不重发，取消或撤销不能视为外部效果不存在。

[Turn-scoped disclosure](10-m3-evidence.md#turn-scoped-disclosure) is opt-in for preselected files. Host and Worker derive and check the same index. The Worker checks current frame membership; the Host independently checks the file operation. Neither search nor Skill selection replaces approval. Historical tool results do not grant access in a new turn.

[Managed Hook owner loss](10-m3-evidence.md#managed-hook-owner-loss): the approved Node process watches a separate pipe, not stdin. Loss of its Host retires the request and leaves uncertain effects unresolved. A child PID disappearing does not prove external rollback.

[手机草稿重试](10-m3-evidence.md#手机草稿重试)只在原交互白名单、原会话和有效配对链路下进入单一 Inbox。带 `submissionId` 的新消息等提交事件确认；原收据命中时提示手机刷新历史，不再广播新用户消息。手工重试与新的同文发送分开。旧 v2 客户端不传该字段时行为不变，身份不授予文件审批权。

[手机单轮文件审批](10-m3-evidence.md#手机单轮文件审批)仅限受信宿主另外指定的配对 ID、设备身份、交互族、文件工具和撤销信号。以已提交用户消息、当前 Turn、Host 挂接和原物理链路绑定。手机在应用内核对目标并确认单次操作，与原桌面页面共用一份待决请求。补帧只提示重同步，重连不重发旧授权。桌面页面退休终止整个请求，手机失联不剥夺桌面决定权。

### 共存版的共享装配

`--tengen2-managed-project` 只让独立测试身份在窗口启动画面之后、会话 IPC 注册之前发起[本机确认](../../../apps/desktop/src/main/agent-runtime/coexist-project.ts)。确认后的项目进入唯一共享组合根，子进程按需启动。已有 JSONL 不更换后端，原窗口按路径重开受管会话，无需发送族 ID。工作模式指令沿用私有 Worker 管道，独立于 Batch 的单族临时目录。见[测试流程](../../../apps/desktop/scripts/README.md#用原项目窗口试用受管会话)及[证据](10-m3-evidence.md#共存版项目窗口)。

### 共存版自动化

`--tengen2-managed-automation` 在同一项目组合根挂接[按任务确认](../../../apps/desktop/src/main/agent-runtime/coexist-automation.ts)，不启用 MCP。原 Scheduler 复用项目会话分配器，手动与定时提交都走原 Inbox 和受管 Host。普通交互不会从自动化历史继承授权。见[使用步骤](../../../apps/desktop/scripts/README.md#从自动化页面运行受管任务)和[实测范围](10-m3-evidence.md#共存版自动化)。

### 共存版知识库

单独确认 `--tengen2-managed-knowledge` 后，原共享知识服务向每轮独立 Host / Worker 注入固定加工配置；首屏后按当前设置恢复原轮询。主窗口会话与加工批次不共用可写会话或文件能力。加工记录只由[目录线程](../../../apps/desktop/src/main/agent-runtime/managed-directory-reader.ts)按轮次复核，在[原查看器](../../../apps/desktop/src/main/conversations/desktop-session-viewer.ts)展示，不启动加工进程。见[回看证据](10-m3-evidence.md#知识加工记录回看)。

### 共存版批量项目

`--tengen2-managed-batch` 只为[所选批量项目](../../../apps/desktop/src/main/agent-runtime/coexist-batch.ts)配置专属运行时。原服务核验任务快照，原队列按槽分配，释放进程后原会话查看器走目录线程。见[使用步骤](../../../apps/desktop/scripts/README.md#从批量任务页面运行受管项目)和[复验范围](10-m3-evidence.md#共存版批量项目)。

### 共存版内容插件

`--tengen2-managed-content` 由共存版为项目注入[原插件页面桥](../../../apps/desktop/src/main/agent-runtime/coexist-content.ts)。[独立 Host](../../../apps/cli-host/src/durable/managed-content.ts)核对固定摘要目标和参数，Worker 通过原持久化任务等候页面完成。授权、待执行处理器和查询都绑定原激活代次。详见[原包证据](10-m3-evidence.md#共存版内容画布查询)。

### 共存版远程项目

`--tengen2-managed-remote` 由[桌面连接桥](../../../apps/desktop/src/main/agent-runtime/coexist-remote.ts)持有原 SSH 或 WSL 连接。项目标识留在目录与会话身份中；会话和收据仍落在本机。独立 Host 与 Worker 复用原页面作业和序列化审批，不启用远端命令环境。参见[使用步骤](../../../apps/desktop/scripts/README.md#从项目窗口查询-ssh-或-wsl-目录)和[断连恢复](10-m3-evidence.md#共存版远程项目)。

### 未满足的放行条件和回退

1. 仅有预设大小的 Worker 池，没有弹性扩缩、跨项目共享及完整生产工具绑定。旧插件独立回归不能替代原插件跨端审批、远端后台任务与 Worker 换代联合验收。
2. 完整产品 Profile、非文本批次、跨场景长稳及最终联合验收暂缓。当前移动、IM 和远程证据限各自已授权的入口与本机协议模拟，不等于所有功能已切换。传输单帧 128 KiB，同步视图分页 16384 个 UTF-16 码元，[单段上限 16 Mi 个码元，单次同步上限 64 Mi 个码元](05-operation-protocol.md#m3-同步视图分段)，首开不是稀疏历史。未知能力拒绝，不改走原 Kernel。
3. [tengen2 本机共存验收](10-m3-evidence.md#tengen2-本机共存验收)已验证 MSI 升级期间按路径、PID、启动时间识别旧进程，拒绝第二个写者，退出后重新挂接。旧进程来自测试版独立版本仓，未占用 MSI 要替换的文件，不代表正式 Inno 升级或所有旧版本兼容。停用显式装配，退休交互，核对未决效果，确认原写者关闭和退出后，成组替换控制端与子入口。不得混用新旧私有封装或让 Kernel 接管已有 Pi 库。
