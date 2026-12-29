# S7 · 验收、灰度和旧路径退役

[总计划](README.md) · [pi-square 实施顺序](12-pi-square.md) · 前置：[真实进程演练](06-process-topology.md)、[独立存储与回退](07-session-migration.md)

测试从 S0 开始积累，本阶段汇总证据，不以包能编译或单次对话成功作为放行依据。公共矩阵列出目标；[本轮工程核验](#本轮工程核验)仅陈述实际覆盖。目标平台和外部资源以[总计划验收范围](README.md#本次验收范围)和[分离决定](12-pi-square.md)为准。未纳入实机验收的平台不因此获得默认切换资格。

## 公共行为矩阵

| 编号 | 起点和连续操作 | 必须观察到 | 最低验证层 |
| --- | --- | --- | --- |
| V1 | Desktop、CLI 和 SDK 创建、切模型、执行工具、关闭重开 | 每轮绑定稳定，历史、用量与终态一致；无 Kernel 回退 | Durable 的 RuntimeHost 合同与宿主集成 |
| V2 | 模型流中排队两条带附件输入、暂停、取回、指定优先、首次停止、再次强停 | 不重复投递，保留部分回复和附件，不把终止意图恢复成输入 | 可控模型流与持久化集成 |
| V3 | 按[本版内置清单](../../../packages/plugins/tenants.json)加载，验证实际使用的动态指令、Skill、Hook、按需工具、审批、取消、重载与撤权 | 用户流程和结果可用；不增加权限，无过期回写，拒绝后零执行，未决效果不重放 | 配套版本的内置插件 + 定向跨进程集成 |
| V4 | 工具并行逆序完成、MCP 断开、子代理追加与取消、父会话恢复 | 结果按调用顺序提交；失败不覆盖上次成功；任务与资源不重复创建 | 真会话、假外部服务 |
| V5 | [崩溃窗口](05-operation-protocol.md)逐项退出、重连、重复递交、审批变更 | 可验证操作只发生一次；未知状态不重放，能定位原操作 | 独立进程 + 临时存储 |
| V6 | 旧产品与新产品在同一合成工作区并存，尝试列表、搜索、预览、直接打开、续问、分叉和备份还原 | 旧历史零读取、零写入、旧插件零激活；同名 ID 不串线；新族冷恢复和回退保留单写者 | 目录、IPC、CLI、文件系统集成与隔离制品 |
| V7 | SSH 断连、无头运行、IM/移动端观察与取消、UI 刷新 | 目标与授权不改变，重连无重复命令，无交互端时不默认批准 | 真实宿主入口 + 本地隔离服务或协议模拟 |
| V8 | 制品身份、验签与升级，冷启动、大历史翻页、并发、慢消费者、退出 | 独立签名与升级族，拒绝旧产品及篡改包；无孤儿进程、无界队列或重启风暴 | 平台制品检查、实际验签及压力验证 |

V3 允许内置插件、SDK 和宿主接口同步升级。旧包无需重建、任意第三方插件可运行均不再是放行条件；不得仅为旧插件保留第二套执行路径。已有旧操作的来源、权限与收据仍须核实。

以 [Pi 回归](../../../packages/runtime-pi-durable/test/)、[独立进程和产品合同](../../../packages/coding-agent/test/durable-backend/)及宿主入口验证。迁移队列、中断、异步续跑和上下文的公共断言，不保留原执行器、旁挂文件或双跑夹具。

## 本轮工程核验

**2026-12-30，G0，不进 G1。** 从主仓 `0036e458`、市场 `381b661` 接续。查看[逐项证据与恢复条件](13-g0-acceptance.md)。下表是本轮增量，不代表上一轮所有用例均已重跑。

| 编号 | 增量实测 | 未通过或未覆盖 |
| --- | --- | --- |
| V1 | IM 合法档位首轮与换档续问、深路径 Print、Desktop 真实 Fresh 启动及设置 | 真实模型和签名宿主联合流程未验 |
| V2 | 60 组流中取消、并发换代，UI 刷新后保留模式 | 新会话未发草稿刷新后为空；未在真实模型 UI 上完成附件排队和两阶段停止 |
| V3 | 独立市场 `e00b50f`、无自身 Git 元数据的主仓归档副本与生产基准 12 包、718 个摘要一致；10 个 CSS 入口回归通过。9 可装、3 拒绝覆盖；过期缓存和损坏包拒绝 | 未正式上架，未在签名应用上完成逐项交互；其他平台构建未验 |，9 可装、3 拒绝覆盖；过期缓存和损坏包拒绝 | 无 Git 元数据副本 10 份 CSS 不同；无正式上架和签名应用全流程 |
| V4 | Team 账本 13 项、撤权与成员发布去重；未授权 UI 提示；Canary 真实 Host/Worker 四轮知识处理、同族读取、拒绝错轮与撤权 | 未进行远端成员协作；Scheduler 与 Batch 互斥，不以分项测试代替联合 Electron 验收 |
| V5 | 安装版 Worker 强退、缺件拒绝、原键重提；独立 IM 八槽 `/new` 交锁；两代 DesktopRuntimeHost 写者占用时拒绝交接，退出后目录 Worker 核验通过 | 活跃异族写者可能阻止新建；未知外部效果不能补发；不是两代 Electron 退出 |
| V6 | 删除旧分片导出。CLI 两代原族恢复和退回、隔离还原；复制目录拒绝接管 | 非永久还原，未进行跨设备灾备 |
| V7 | Fresh 窗口、SSH 回环、IM 真实 CLI + 回环模型、WSL 替身、移动镜像与真实本地 WebSocket | 无实网 SSH、独立 WSL、真实 IM、移动真机及跨平台组合 |
| V8 | 只读候选验签及 Windows 两类拒绝，CLI 离线安装升级卸载；11900 轮、四并发与两组各 30 个冷样本；百会话长测两组均越过首小时 | 正式信任链、独立沙盒、MSI 和 8 小时长稳结论仍缺；并行负载冷启、历史、恢复超限 |

### 2026-12-29 隔离基线

早期 S7 从 `4555a35b` 开始；市场与独立终审从 `67673044` 继续。以下为隔离验证，**没有从 G0 放量**。测试套件有重叠，不累加为全仓一次通过。见 [S7 独立终审与复测数据](12-pi-square.md#独立终审与市场候选)。

| 项目 | 已核对的入口和连续操作 | 证据边界 |
| --- | --- | --- |
| V1 | [桌面宿主](../../../apps/desktop/src/main/agent-runtime/runtime-host-contract.test.ts)、[CLI](../../../apps/cli-host/test/durable-runtime-host.contract.test.ts)、[SDK](../../../packages/coding-agent/test/durable-backend/sdk-session.test.ts)：创建、工具、用量、切换与重提；失败重开不发第二次 | 合成模型与独立 Worker；未操作已运行的应用 |
| V2 | [项目窗口](../../../apps/desktop/src/main/agent-runtime/coexist-project.test.ts)和 [Inbox](../../../packages/runtime-pi-durable/test/queue-recovery.test.ts)：流式排队、附件、撤回、优先、停止与强停、强退重开 | 渲染镜像及取回草稿不是第二个执行队列；未做真机点击 |
| V3 | [随包入口](../../../apps/desktop/src/main/plugins/durable-plugin-runtime.test.ts)、[受管插件](../../../apps/desktop/src/main/plugins/marketplace-plugin-store.test.ts)、[候选验收](../../../apps/desktop/src/main/abilities/open-marketplace/marketplace-candidate.local.test.ts)：12 项中 9 项验证装卸和授权，3 项拒绝覆盖；同版重装旧入口失效 | 市场仓本地生成 v3，模拟下载；未发布、未在签名应用里逐项点击 |
| V4 | [子任务](../../../packages/coding-agent/test/durable-runtime/host-child.test.ts)、[子后端](../../../packages/runtime-pi-durable/src/children/backend.test.ts)及 [Host](../../../packages/coding-agent/test/durable-runtime/runtime-host.test.ts)：并发、追加、取消、工具与 MCP 失联重开 | 本地管道和模拟外部效果，进程退出不是远端操作已取消的证明 |
| V5 | [强退与重提](../../../packages/coding-agent/test/durable-backend/processes.test.ts)、[进程组](../../../packages/runtime-node/test/durable-pool.test.ts)、[关闭失败](../../../packages/runtime-pi-durable/test/hardening.test.ts)、[账本](../../../packages/runtime-pi-durable/test/ledger.test.ts)：原写者清理、等待退出、原键恢复 | 对物理关闭注入连续失败，确认前不交锁；无法核实的外部效果不重发 |
| V6 | [目录](../../../packages/runtime-node/test/durable-catalog.test.ts)、[只读快照](../../../packages/runtime-pi-durable/test/offline.test.ts)、[还原故障](../../../packages/runtime-pi-durable/test/scratch-recovery.test.ts)：旧根拒绝、整页查权、变更失效、还原失败保留原件 | 同产品同族，原锁下一致副本还原到临时目标；非迁移、跨设备灾备或永久还原 |
| V7 | [远程镜像](../../../apps/desktop/src/main/remote-control/desktop-remote-mirror.test.ts)、[受管消费者](../../../apps/desktop/src/main/agent-runtime/durable-consumers.test.ts)与 [SSH/WSL](../../../packages/ssh-transport/README.md)：观察、取消、断线、重绑、撤权与迟到结果 | 回环与合成身份，不代表真实 SSH、WSL、IM 平台或原生移动端验收 |
| V8 | [租约](../../../packages/runtime-node/test/durable-lease.test.ts)、[监督器](../../../packages/runtime-node/test/durable-supervisor.test.ts)、[新采样](12-pi-square.md#独立终审与市场候选)：大历史、慢观察、四会话改树与换代退出；Desktop 打包合同 162 项，CLI 隔离副本安装合同 18 项 | 工程样本非性能上限。没有父仓外独立安装、正式签名、实际系统验签、两代升级、渠道或长稳放行证据 |

## 证据与阈值

- **硬门槛为零**：越权、重复外部效果、同库双写、已确认输入丢失、凭据泄露、不可恢复的历史损坏、错误路由。任一例立即停放量。每个终态必须能关联提交及原因；未决操作有清单和处置入口。
- **性能门槛**：Windows 固定负载 P95 冷启 ≤ 5000 ms、首增量 ≤ 50 ms、取消 ≤ 20 ms、离线历史 ≤ 80 ms、换代恢复 ≤ 2000 ms。并行和降负载分别判定，不相互抵消。见[硬件、样本和长稳要求](13-g0-acceptance.md#windows-性能门槛与实测)。其他平台需独立基线；阈值未定、样本不足或超限不能默认切换，不将上游网络波动计作本地性能。
- **诊断**：按版本汇总受管根与分支的错误、恢复阻断、队列积压、锁争用、重启率及迟到事件；不保留旧执行器或导入的零值计数。关联标识局部脱敏，不上报提示词、参数、附件路径、原始输出或凭据。[主进程摘要](../../../apps/desktop/src/main/agent-runtime/durable-control-summary.ts)不代表所有子进程故障和物理锁争用都已覆盖。[本机待核实操作](11-m4.md#m4-b-恢复失败后的待核实操作)限本次恢复失败的单个逻辑会话，不是全局清单或物理终态。
- **仓库门禁**：每批代码遵循[质量门禁](../../dev/quality-gates.md)与[测试同步](../../dev/change-test-sync-guide.md)，运行 `pnpm run check:quick <file...>`、`pnpm run test:impact <file...>` 和受影响类型检查。使用仓库 Node 包装器补跑未选中合同，登记跨包映射。真实进程测试使用隔离环境；不擅自启动用户 Desktop、调用付费模型或运行需授权的 UI 验证。

## 灰度与撤回

| 批次 | 启用范围 | 扩大前条件 | 停止动作 |
| --- | --- | --- | --- |
| G0 | CI、临时数据、模拟 Provider | V1–V6 有重复运行证据 | 关闭试验入口，保留脱敏失败样本 |
| G1 | 显式选择的内部新会话 | V1–V8 通过，按目标平台完成备份还原、故障与升级演练 | 停止新建，只保留版本匹配的 pi-square 恢复入口 |
| G2 | 按宿主和平台逐批开放新建 | 每批先记录目标样本与观察时长；无硬门槛事件，性能达标，恢复阻断有处置 | 只回滚该批的新建策略，不转移在途 Run |
| G3 | 经验证的平台默认使用 Durable | 目录、离线访问、安装升级、插件和回退都可用 | 依 [S6](07-session-migration.md) 按格式保读，必要时隔离故障族 |

若发生安全或数据事故，除停止新建外立即暂停相关执行、撤销相应能力、保护存储证据；不能为了保持可用性继续写入。回退控制面版本前检查协议和磁盘兼容，不能只降级 npm 包。

[本机隔离演练](11-m4.md#m4-b-本机项目停发与恢复)与[受信 CLI 进程组演练](11-m4.md#m4-b-受信-cli-进程组停发)覆盖启动时的仅恢复策略。[受信 CLI 进程组](11-m4.md#m4-b-cli-运行中停发)和[共存版本机项目](11-m4.md#m4-b-本机运行中停发)也能在运行中停止新建，不打断已派发的装配或在途审批，重新开放须重启。仅恢复入口保留相同授权下的已有会话写入，不提供事故隔离，不能替代上述停机、撤权或证据保护。

## 版本治理和退役

1. 精确锁定 Pi 依赖组。升级记录发布差异、补丁、存储升级、只读降级、插件兼容和每个受影响场景的结果。禁止深导入私有实现；不得手改安装目录。补丁须有失败样例、上游跟踪和移除条件。
2. 核实新项目的每个入口不再依赖旧执行器、旧存储根、旧凭据及旧第三方插件；对旧路径的拒绝须发生在读取正文、引导指针、执行脚本或调用模型之前。不以扫描旧库的方式证明隔离。
3. 旧执行代码和测试对照一并删除，不删用户数据。只对 pi-square 自己的会话、未决操作、内置插件和消费者验证回退。代码签名身份、操作系统信任链和更新来源另行验收；未签名 QA 只能作开发证据。
