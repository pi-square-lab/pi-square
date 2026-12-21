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

增加构建与安装烟测：子进程入口、SQLite、资源路径、签名/打包、启动握手、异常退出和升级后旧进程识别。出现泄漏或权限回退时停止新分配，回收本批进程；仅在完成写者交接后回退到同格式的已验证版本。

## M3 隔离实施与实测（2026-12-21）

**边界：只完成受管进程基础与隔离装配，生产多进程未放行。** 以 `6fa331c` 为 M2 对照，版本、性能、命令和门禁见[验收记录](10-m3-evidence.md)。没有变更原 Kernel 的默认选择、插件 SDK 或 UI。不能把 CLI 离线安装和 Desktop 暂存烟测等同于全部生产宿主验收。

### 进程与数据流

- [监督器](../../../packages/runtime-node/src/durable-supervisor/index.ts)只接受受信绝对入口，最小环境、空 `execArgv`、独占 fork IPC；先 Host 后 Worker，每组一个根族、一个 Worker。旧进程必须收到 `exit` 或确定根本没有创建 PID。断连、心跳超时、发出 kill 均不算交锁。默认三次显式重启，100 ms 指数退避、封顶 30 s；并发同角色合并，不重放命令。Host 失联同时退休 Worker，不能只把 Worker 重新接到本机工具。
- [进程连接](../../../packages/runtime-node/src/durable-session/processes.ts)沿用 S4 握手、截止时间、方向和授权。先绑定 Host 的 Worker 代次再允许打开。父进程只中继配对的能力帧，不解析物理执行结果；Worker 经原 `createDurableSessionBackend` 装配，仍由 Pi 调度。会话身份、工作区、主体和绑定修订不来自模型。Host 持有模型凭证、S1 系统能力及 S4 操作收据；[模型代理](../../../packages/runtime-node/src/durable-session/model.ts)只传目录键、上下文及受限选项，禁止 Worker 指定端点、凭证和重试策略。
- [控制端](../../../packages/runtime-node/src/durable-session/control.ts)与 [Worker](../../../packages/runtime-node/src/durable-session/worker.ts)透传提示、排队、重提、继续、取消、队列命令、改名、模型选择、分支和历史。同步读使用 Worker 提供的可重建视图，不取得同库写者。事件与命令共用提交水位；丢失提交需要重订，按原 Entry 和 Turn 在新视图中补交，不按增量猜消息。保留最近两轮有界边界和提交引用，不缓存可执行消息。过旧的观察缺口要求重新打开，不能把终态静默丢掉后报成功。
- `session.view`、`model.event`、`session.cancelWait` 使用有序通道的独立数据序号；不淘汰或清空物理操作去重表。普通请求 64 槽，等待撤销单独计数，查询与控制有保留槽。等待取消与中止实际轮次不同；重订期间中止仍可发送。命令等待 30 分钟不代表外部效果的终止期限。`reconcile` 只交给原 Backend 控制口：未知不接受确认，可信终态也须原 ID 和状态一致；确认不覆盖已中断的历史、不解除 Inbox 冻结。

### 已验证的故障窗口

| 场景 | 结果与证据 |
| --- | --- |
| 争写、启动、排空、父进程消失 | [真实子进程监督](../../../packages/runtime-node/test/durable-supervisor.test.ts)：版本和代次不兼容、无响应、阻塞退出、强退、重启冲突及熔断。Windows 父 IPC 断开能走清理；硬杀父进程只证明两 PID 消失和 SQLite 写权可重取，不保证 JS 清理回调。 |
| Worker 持久挂起后强退 | [三进程流程](../../../packages/coding-agent/test/durable-backend/processes.test.ts)：带附件，产品门 → 审批 → Host S1 沙箱读取 → 原 Task 挂起。替换源文件后杀 Worker，重开从原操作返回旧内容，只有一次审批、一次物理启动、一条工具结果；拒绝审批时零启动。 |
| Host 被杀 | 新代可看中断历史，按原键查询为 `unknown`，拒绝继续和新输入。受控外部终态到达，错误 ID、错误状态仍拒绝；核实成功且明确确认后，下一输入仍排队，显式恢复才请求模型。 |
| 重复、背压与换代 | [私有协议回归](../../../packages/runtime-node/test/durable-session.test.ts)及上述三进程流程：4100 帧、满载后 63 个等待撤销与活动轮中止、64 个等待与释放、31 秒续跑、静默模型撤权、128 个增量后完整正文和终态，旧 scoped view 不得关闭重开后的实例。 |
| 构建与制品 | [CLI 独立编译](../../../apps/cli-host/scripts/compile-standalone.mjs)打包 Worker、Host、自检入口；[Desktop 暂存](../../../apps/desktop/scripts/durable-package.mjs)复用，Main 别名不变。npm 离线安装与 Electron 45.7.0 暂存目录各验证正常重开、强杀持锁 Worker 后重开、四条消息及 Host 收据。 |

### 未满足的放行条件和回退

1. 不能把单根隔离组当作宿主级共享进程池。生产 Desktop/CLI 组合根、IM、定时、批量和移动端尚未统一使用此分配与交互路径。现有 Renderer 重载、镜像与 IM 合同回归不证明三进程下的旧页审批失效。S4 原插件夹具也不证明所有插件已进入独立 Host。
2. 普通文本与受管读的证据不能替代全部 SSH、MCP、命令进程组、远端后台任务、真实模型网络与硬撤权矩阵。无界面时未提供的端口明确拒绝。帧上限 128 KiB，控制视图按 16384 个 UTF-16 码元分段，总量最多 16 Mi 个码元；尚不是大历史稀疏投影。不能承诺任意图片、Provider 负载或全部旧同步端口等价。
3. 无正式签名安装、升级遗留进程及跨平台制品证据。停止显式分配，拒绝旧页交互，按键核对未决效果，等 Worker 退出、核验租约，再收尾 Host。保留执行库、相邻文件和收据；禁止旧 Kernel 接管、双跑、自动补发或进入下一阶段。
