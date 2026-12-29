# Tengen 持久化 Agent 与多进程宿主实施总计划

**M0、M1、M2 已验证；M3 收敛工程范围完成；[M4 产品接入、隔离停发与历史共存](11-m4.md)进行中，生产仍使用原 Kernel。** 2026-12-28 更新。原始源码 `cfe4d504`，计划 `6d392b1`，S1 记录 `bb2656d`，S2 起点 `e68d8be`、实现 `6e6081e`，M2 起点 `da429303`、实现 `f352203`、选测 `c1af2fd`，M3 对照 `6fa331c`，收尾前 `a4f4257`。Pi Durable `1.10.0`。架构依据：[长期架构决策](../../adr/durable-agent-host-core.md)与[单队列准入扩展决策](../../adr/durable-inbox-admission.md)。

> Tengen Runtime 负责控制，**Tengen Durable Backend 是会话适配层**，Pi Durable Harness 负责执行，Host Core 管理真实系统能力与资源。产品策略和插件生态归 Tengen Agent Platform。

不把多语言重构、替换全部 Provider、另建远程服务或默认退出后常驻纳入本计划。沿用现有 TypeScript / Node.js / Electron。已有外部程序保持各自接口；内置插件及其 SDK 按下述范围共同演进。

## 本次验收范围

以下边界适用于本总计划及各分册。范围调整不追溯改写历史实测记录，也不等于未测场景已通过。

- **项目分离（2026-12-29，优先于下文旧范围）**：Tengen 在本地提交后保留原状，新架构在同级独立项目 `pi-square` 继续。新项目采用独立产品身份和代码签名，不兼容或迁移 Tengen 与 tengen2 会话，不继承旧插件、凭据和授权。原有共存、历史导入和续接仅作原项目的验证记录，见 [M4 后续方向](11-m4.md#后续方向2026-12-29)。

- **插件兼容范围（2026-12-28，优先于原方案）**：只保证目标版本实际随包发布的内置插件正常工作，不要求兼容所有旧版或第三方插件。允许同步升级内置插件、SDK 和相关接口，主动适配 Durable 架构；不为旧插件保留冗余兼容层。先按[打包清单](../../../packages/plugins/tenants.json)核实实际依赖，再决定需要哪些 Hook 等能力。验收以用户操作、结果和副作用为准，详见 [M4 插件范围](11-m4.md#内置插件与接口演进)。

- **本轮收敛范围（2026-12-23）**：优先接通真实产品服务、原有能力及故障恢复，保留 Windows 独立安装升级和存储共存回退的既有证据。完整产品 Profile、长时间稳定性与最终联合验收暂缓，不作为当前工程推进的阻塞项，也不将暂缓项视作通过。按受影响的产品流程定向验证，不逐项重复全分支回归。
- **暂缓**：macOS、Linux 完整实机验收。当前实机目标为 Windows x64，保留跨平台兼容性与可执行的自动化检查。恢复其他平台实机验收前，不用 Windows 的结果替代其放行证据。
- **不纳入本计划**：正式签名，以及使用真实移动设备、IM 账户或远程服务器的联合验收。这些事项不再阻断里程碑，不改变独立发布流程的要求。
- **工程验证方式**：移动端、IM 和远程能力使用真实宿主入口配合本地隔离服务或协议模拟，验证审批、撤权、断连、恢复和防重复执行。保留 Windows 安装升级与回退要求。
- **本机 Windows 验收（2026-12-23）**：用户允许在当前设备以独立 `tengen2` 身份进行完整测试，包括安装、覆盖升级、回退和卸载。不得接管正式 Tengen 的安装、注册表、快捷方式、文件关联、用户数据或运行进程。这不授权直接运行正式版安装器或发布制品。
- **真实模型授权（2026-12-21）**：用户已允许本计划后续测试持续使用 `DS/deepseek-flash`，包括必要的真实付费复验，无需逐次再次确认费用。仅限该模型；不得换用其他服务或账号。使用隔离 Desktop Debug，先启动并确认就绪。需要填写或更新端点时，通过提问提醒用户只在本机窗口配置，不在对话、日志或仓库记录端点、密钥及私有内容。默认用最少的合成输入，回归和压力测试优先采用本地回环；未确认的外部操作不自动重放。此授权不改变 CI、发布或默认产品路由。

## 目标架构

**Tengen Durable Backend** 是 Tengen 对 [RuntimeHostSessionBackend](../../../packages/runtime-core/src/runtime-host/session-backend.ts) 合同的实现，也是 Tengen 会话语义与 Pi Durable 公共 API 之间的适配层。Backend 是它对宿主的角色，适配是它的职责。它不是 Pi 官方提供的另一套执行器，**不在它上方或下方再建职责重叠的通用 Tengen Adapter**。现有包名 `@tengen/runtime-pi-durable` 和工厂 `createDurableSessionBackend` 保持不变。

### 当前接入（生产仍为进程内，隔离路径另支持独立 Host 与 Worker）

```text
RuntimeHost → RuntimeHostSessionBackend（合同，每个会话只选一个实现）
              ├─ 原 Kernel 后端（生产默认）→ TurnPipeline → 原会话存储
              └─ Tengen Durable Backend（隔离注入）→ Pi Durable Harness → SQLite
```

[后端工厂](../../../packages/runtime-pi-durable/src/backend.ts)负责装配和释放，[会话实现](../../../packages/runtime-pi-durable/src/session.ts)直接管理 Harness。模型桥、工具桥、准入和事件投影都是这个适配层的内部模块，不是串联的后端。不得在旧 `TurnPipeline` 内嵌套 Harness，也不得为每次提示重建执行存储。

| 责任方 | 负责什么 | 不负责什么 |
| --- | --- | --- |
| Tengen Runtime / RuntimeHost | 会话身份与目录、后端路由、准入规则、配置版本和对外会话合同 | 不直接调度 Pi Task，不向公共 API 或插件 SDK 暴露 Pi 类型 |
| Tengen Agent Platform | Profile、Mode、Prompt、Skill、Hook、插件和团队规则，提供受信的产品绑定 | 不把产品策略下沉到 Pi，不代替宿主授权 |
| Tengen Durable Backend | 将 Session Ports 映射到 Harness；落实请求去重、身份关联、模型与工具桥接、恢复核验及已提交事件投影 | 不另写 Agent Loop、可消费队列、执行日志或宿主自动重试循环 |
| Pi Durable Harness | 推进 Run、Generation、Tool Task，管理 Inbox、等待、检查点与事务提交 | 不决定产品权限，不绕过受管能力直接操作系统 |
| Host Core | 权限与撤权、凭证、资源配额、物理 Operation、存储位置与写者交接 | 不决定下一轮推理，不把物理操作状态当作 Agent 执行历史 |

[M3 隔离组合](../../../packages/runtime-node/src/durable-session/processes.ts)让控制端持有 Session Ports 代理，Worker 独占原后端与 Harness，Host 提供模型、审批和受管操作。三进程样本、CLI 安装探针与 Desktop 暂存探针不自动装配到用户会话，不能代替完整生产部署。

### 目标部署（尚未在生产启用）

```text
Desktop Renderer / CLI / Mobile / IM
                │ Tengen 公共会话 API
                ▼
控制进程：RuntimeHost + Agent Platform ── 授权、撤权、交互 ──┐
                │ Session Ports 代理：命令、事件、历史查询   │
                ▼                                           ▼
Agent Worker：Tengen Durable Backend ── 受控能力请求 ──► Host Core 进程
                │ Pi 公共 API                               │
                ▼                                           ▼
         Pi Durable Harness                         文件、命令、SSH、MCP、
                │ 单写者                            模型网络、插件执行宿主
                ▼
         Durable 执行存储
```

控制进程中的 Session Ports 代理只负责跨进程传输，不再解释业务语义、持有同库写者或独立推进任务。产品策略可在 Worker 中通过受信模块运行，所有权仍在 Agent Platform。进程间只传经过校验的描述、标识与事件，不传可执行对象。既有 Renderer 插件通过主进程桥接，不假设它们能直接在 Node 中运行。

### 双后端仅用于迁移

长期保留会话后端合同，不长期维护两套完整执行器。迁移期用相同合同和隔离样本做新旧差分验证，不对真实输入双跑。既有会话按存储归属打开；归属不明、绑定丢失或外部结果不可核实时停止，不能换后端重试，也不能把 Pi 库交给原 Kernel。

默认切换、批量迁移和删除旧执行器需要分别决策。按 [S7 退役条件](08-verification-rollout.md#版本治理和退役)，全部受支持会话有验证过的继续工作路径、回退窗口结束、公共合同消费者完成迁移且另获批准后，才删除旧执行器及其重复调度逻辑。可保留必要的历史读取器；保留读取能力不等于保留第二套执行内核。

**贯穿全程的验收场景：** 用户发送带附件的消息，模型按需加载内置插件工具，等待授权，启动可查询的后台操作。关闭 UI、重启 Worker，再打开会话，能看到已提交进度；原操作不重复启动，结果只交付一次。若操作状态无法核实，明确提示中断，不冒充成功。另以普通文件工具完成不依赖界面的同类场景。

## 分册与放行顺序

每行是一项可独立评审的交付。`依赖` 指进入验收前必须通过的阶段；可以先做设计或测试夹具。放行状态见下方里程碑，试验通过不等于生产切换。

| 阶段与方案 | 牵头模块 | 依赖 | 放行证据 |
| --- | --- | --- | --- |
| [S0 基线与可行性](01-baseline.md) | Runtime、AI | 无 | 现有行为样本、上游能力差距、阻断项裁决 |
| [S1 Host Core 能力收敛](02-host-core.md) | Capability、Node、Desktop | S0 | 读写和命令经过相同授权与资源管理，拒绝时零副作用 |
| [S2 Tengen Durable Backend](03-durable-backend.md) | Runtime、AI、存储 | S0、S1 最小读工具 | 新会话完成模型→工具→模型，重开可读，单一队列与写者 |
| [S3 产品与插件兼容](04-product-compatibility.md) | Coding Agent、Plugin、Team | S1、S2 | 本版内置插件的实际工作流可用，停止、续跑、压缩和子代理符合产品合同 |
| [S4 进程协议与操作恢复](05-operation-protocol.md) | Host Core、Tengen Durable Backend | S1、S2 | 断连、迟到回执、撤权与状态不明均有确定结果 |
| [S5 全面多进程化](06-process-topology.md) | Desktop、CLI、平台 Runtime | S3、S4 | 真实子进程故障矩阵、资源回收和打包验证通过 |
| [S6 会话兼容、迁移与回退](07-session-migration.md) | 存储、Runtime、历史 UI | S2；切换演练需 S5 | 混合目录、离线读取、故障回退和备份还原演练 |
| [S7 验收、灰度与退役](08-verification-rollout.md) | 跨端集成与发布 | S0–S6 | 按宿主切换新建默认值；旧链路仅在满足退役条件后删除 |

## 怎么推进

1. **先证明能接入。** 首个变更只建立旧后端合同样本，不改默认后端。第二个变更在隔离目录验证 Pi 的模型桥、写者交接和等待恢复。随后以一个只读工具打通 S1 → S2；不要先建立全套空包或全量 RPC。
2. **并行补齐行为。** S2 通过后，S3 验证产品流程，S4 验证跨进程操作，S6 先备好旧格式样本和离线读路径。三条线共用同一套身份和结果合同。
3. **分进程验证。** 先拆 Host，再拆 Worker，最后收敛插件、MCP、后台操作与宿主交互。每一步都可单独停止推广；不在正在运行的 Turn 中换后端。
4. **最后切换。** 先支持新旧共存，再开放新会话，最后评估历史转换。默认后端切换、历史批量迁移与删除旧执行器必须是不同决策。

## M1 架构复核与收尾加固

在 `d45f5b2` 基线上复现并修正以下三项。仍由 Tengen Durable Backend 直接适配 Harness，没有新增通用适配层，也没有改变原 Kernel 的默认路由、JSONL 格式或插件合同。

| 边界 | 修复前 | 加固后的验收结果 |
| --- | --- | --- |
| 会话默认模型 | 单轮指定 B，重开后普通追问仍使用 B；显式切换后未发消息就关闭，选择又会丢失。 | [后端](../../../packages/runtime-pi-durable/src/session.ts)只持久化会话默认模型键，消息保留实际调用的模型。默认 A → 临时 B → 重开恢复 A；显式切换即保存。打开时显式选择优先；旧隔离库无字段时使用宿主初始值，不能从回复猜测。已保存的选择无法恢复时明确报错，允许显式重选。 |
| 关闭与写权交还 | 取消失败会跳过绑定释放和交锁；重试关闭可能重复取消，装配回滚失败还可能失去清理入口。 | [工厂](../../../packages/runtime-pi-durable/src/backend.ts)分别处理停止、存储关闭、绑定释放和交锁。取消失败仍报告错误；只有确认存储关闭才交锁。重复关闭不重复取消；未交付的装配若持续关闭失败，由[原租约](../../../packages/runtime-pi-durable/src/storage/lease.ts)保留清理入口，同族再开前先完成回滚。 |
| 旧队列旁路 | 仅靠组合根不注入旧存储，误配后仍发生读、写和删除。 | 通过[会话端口](../../../packages/runtime-core/src/runtime-host/session-ports.ts)分别声明模型恢复和队列持久化归属。自持久化队列仍投递事件，但对旧旁路零读、零写、零删除；未声明的后端沿用历史推断与原旁路。 |

**验证证据**：Windows、Node 24.24.0、pnpm 12.29.0。新增 [13 项隔离回归](../../../packages/runtime-pi-durable/test/hardening.test.ts)与 [1 项混合宿主合同](../../../packages/runtime-core/test/runtime-host/execution-mode-turn-boundary.test.ts)。独立复审补充了凭证端异常脱敏、装配回滚连续失败及写入与关闭先后失败的反例，修正后复核通过。`pnpm run test:changed --base d45f5b2` 共 24 文件 196 项通过；另跑旧 Kernel、S1 受管读、S2 集成与租约 5 文件 24 项通过，有重叠不累加。两包构建、`check:types:build-surfaces` 和 `pnpm run check` 通过。

**M1 当时的限制与回退**：未确认物理关闭时继续保锁；进程内清理记录不是跨进程操作恢复机制。收尾前代码对照为 `d45f5b2`；回退时停止隔离入口，保留原库，不交给旧 Kernel。当时维持 [S2 隔离验收](03-durable-backend.md#门禁与停止点)范围，未启动 M2。

## M2 隔离验证与停止点

- **版本**：`feat/durable-agent-runtime`，基线 `da429303d65c31f710e5f082f07ca68d7c2a8d06`，实现 `f352203f4422a801eafbdc2968a33f25df0d7549`。Windows x64，Node 24.24.0、pnpm 12.29.0。`pi-durable`、`pi-ai`、`chord`、`pi-schema` 均为 1.10.0；[原补丁](../../../patches/@earendil-works__pi-durable@1.10.0.patch) SHA-256 `ebbd514a6c4bb741fb39dec887d0f2d942f1258c5ece53e2db45032a3a1d26af`。核对锁文件、安装位置与五个目标，在真实安装路径反向 `git apply --reverse --check` 通过，未修改补丁。
- **S3**：[产品兼容与原始失败位置](04-product-compatibility.md#本轮补验)。旧 Kernel 同步方法和 Desktop IPC 保持不变；可选异步命令等待原 Inbox 确认。原生后台子任务独立持有模型和子会话，按最终提交计数和认领通知。已提交的插件效果按原来源重建，无键续跑不重复消费。四个 preset 和真实安装归档经 Desktop 贡献链进入隔离会话，未修改插件业务或 SDK。
- **S4**：[操作恢复与裁决](05-operation-protocol.md#原插件与混合批次)。原 `remotion-renderer` 在持有旧租约的宿主中执行，按需加载 → 审批 → 运行中强退 Worker → 重开原库 → 订阅原操作并查终态 → 显式继续；核对附件、模型输入、历史和物理效果。另测四调用混合批次、撤权、失去结果门与换代。未知结果不重发、不推进模型，不交给旧后端。
- **回归**：旧合同基线 4 文件 35 项。联合定向 23 文件 257 项通过，包括原 Turn 装配、贡献、Hook、旧子代理恢复和完整隔离后端；其中 Worker 15 项、后台子任务 28 项、协议 46 项、物理操作 30 项。Desktop 定向 4 文件 45 项，包括原包与归档 6 项、真实安装与激活 30 项。四个 preset 原包分组 12 文件 68 项。分组有交集，不相加。
- **独立复审**：队列与子任务各 4 个原反例复核通过；产品和恢复复审补齐来源、无键消费、改参授权、未派发证明、多行投影以及原结果门检查。原包联合复审增加首帧附件、重开路径、唯一模型末项与订阅 ID 断言，由此发现写唤醒信号后重复订阅并修正。首次整分支运行曾命中 Vite 冷加载超时，改为每套件只预载原模块，逐例安装、激活和卸载；未放宽全局门禁。
- **选测**：`c1af2fd`。最初单选 Host 私有导出无关联测试，改用该导出运行同包回环和 IPC 合同。全分支首次跑绿后，单选 Worker 与 Host 夹具出现 `No test files found`；[选测合同](../../../scripts/quality/quality-gates.test.mjs)原第 780 行新增 6 例全部失败。只为这 6 个启动与装配入口补充[明确映射](../../../scripts/quality/test-impact.mjs)，不改变通用选择、去重、失败语义或基线。独立复审后补齐多父用例断言，合同 136 项通过。10 文件 `test:impact` 实跑：Coding Agent 58 项、Desktop 6 项、后端直接 12 项及关联 61 项通过。
- **质量与合同**：`pnpm run test:quality` 38 文件 439 项、`pnpm run verify:runtime-contract` 30 文件 159 项、`pnpm run verify:artifact:installed` 1 文件 14 项通过。后两项是原 CLI 合同与安装制品，不是 Durable 生产制品。
- **限制**：仅验证隔离装配，媒体、计费、模型、审批交互与跨窗口传输受控。未运行真实 Electron/MF、真实 Provider、付费服务、跨平台制品、任意 MCP/嵌套工具矩阵或宿主与 Worker 同时崩溃下的原插件接管。后台通知按认领至多一次，失败后正文仍可查。尚未发起的串行尾项、无法确认的在途模型/普通工具与无原绑定的记录保守阻断。不对外部世界承诺恰好一次。
- **分支门禁**：`check:quick`、`check`、`check:types:build-surfaces` 通过。对照 `origin/dev`（`a9c8ac8d`）的 `test:changed` 预检及实跑均退出 0，313 个变更文件，无 `selectionErrors`。28 个成功批次，4,994 次通过、65 次跳过，含平台条件跳过，批次可能重叠，非独立用例总数。后端直接 9 文件 100 项；关联集排重后为空，[原选测脚本](../../../scripts/quality/test-impact.mjs)取消排除项复核依赖图，8 文件 98 项通过。多父映射补强断言另以 136 项质量合同复验。
- **回退**：代码对照 `da429303`。停止显式隔离准入，排空连接、撤销旧代、按原键核对外部终态，确认 Harness 与存储关闭后交锁。保留原族目录、SQLite 及其相邻文件、Host 收据和父目录身份标记。不得让旧版本接管 M2 未决任务，不迁移、清库或切换默认值。原会话继续由原 Kernel 处理。

复验时只使用隔离夹具。跨包测试可能加载构建产物；在仓库根目录使用 Bash 按顺序执行，避免与分支回归并发：

```bash
pnpm -C packages/runtime-core run build
pnpm -C packages/runtime-node run build
pnpm -C packages/ecosystem-adapter run build
pnpm -C packages/runtime-pi-durable run build
pnpm -C packages/coding-agent run build
node scripts/quality/run-vitest.mjs --run packages/runtime-pi-durable packages/coding-agent/test/durable-backend packages/runtime-node/src/durable-protocol packages/runtime-node/src/durable-operations apps/desktop/src/main/plugins/coding-agent-hook-adapter.test.ts packages/coding-agent/test/runtime-core/turn-capability-session-assembly.test.ts apps/desktop/src/main/plugins/plugin-agent-contribution-service.test.ts packages/runtime-subagents/test/coordinator-recovery.test.ts --maxWorkers=3
pnpm -C apps/desktop run test src/main/plugins/durable-plugin-runtime.test.ts src/main/plugins/plugin-agent-activation.test.ts src/main/ipc/session-queue.test.ts src/renderer/domains/conversation/hooks/useQueueCardModel.test.tsx --maxWorkers=3
pnpm run test:impact packages/coding-agent/test/durable-backend/{operation-worker,operation-host,isolated-host,product-turn}.ts packages/runtime-pi-durable/test/queue-fixture.ts packages/runtime-pi-durable/src/children/recovery-worker.ts packages/runtime-pi-durable/src/{operation,session,verify-batch}.ts apps/desktop/src/main/plugins/durable-plugin-runtime.test.ts
pnpm run test:quality
pnpm run verify:runtime-contract
pnpm run verify:artifact:installed
pnpm run check:quick
pnpm run check
pnpm run check:types:build-surfaces
pnpm run test:changed --dry-run --base origin/dev
pnpm run test:changed --base origin/dev
```

## M3 验收与停止点

### 2026-12-24 工程结论

| 用户关心的结果 | 本轮已验证 | 边界 |
| --- | --- | --- |
| 能否使用新运行时 | [共存版操作步骤](../../../apps/desktop/scripts/README.md#用原项目窗口试用受管会话)：选定项目和模型后，可在原窗口新建、排队、停止、重开和续问；另有专项入口。 | 仅显式选择的工作模式与固定模型，不是所有能力同时开放。 |
| 旧功能是否可用 | 原 Kernel 默认与 JSONL 保留；自动化、批量、知识、MCP、插件、移动、IM 和远程有各自的场景验证。 | 部分能力仅经受信宿主接入，不是生产默认或完整 Profile。移动原生编译未在本机验证。 |
| 崩溃和取消后会怎样 | [进程池和写者交接](10-m3-evidence.md#真实消费入口与故障)、[重提与撤权](10-m3-evidence.md#手机草稿重试)、[断连恢复](10-m3-evidence.md#共存版远程项目)。已有提交按原键恢复；未知外部效果停止推进。 | 不保证所有外部操作可恢复或恰好一次，不用旧后端接管未决请求。 |
| 能否安全安装和回退 | [独立两代 MSI 实测](10-m3-evidence.md#tengen2-本机共存验收)、[最新 QA 制品检查](10-m3-evidence.md#共存版-qa-0115)、[原格式共存](07-session-migration.md#目录与写者)。 | 最新包只验解包映像和安装表。没有重新安装、正式升级、永久备份或数据转换。 |

停止在显式受管装配。完整产品 Profile、长稳和最终联合验收暂缓；本结论不授权生产切换、迁移或退役。

### 分项证据

- **S5**：[进程职责、故障矩阵与未满足项](06-process-topology.md)。显式启用单 Host 固定池，默认一个 Worker，按族最多 8 个槽。真实桌面宿主、CLI、IM 文本和[多任务 Batch](10-m3-evidence.md#批次多任务隔离)通过有限范围验收；移动镜像可按原客户端顺序[打开查看并接收终态](10-m3-evidence.md#移动查看与终态交付)，也可[中途旁观和中止原轮次](10-m3-evidence.md#移动镜像中途接入)，不凭旁观权限开启新轮次。此前 Windows Renderer 已在隔离装配验证发送、审批、重载和续问。未开放日常会话切换。
- **S6**：[共存与回退裁决](07-session-migration.md)。活动目录读取原写者，离线副本支持按族告警，身份不完整时只读保护。Pi 公开接口不能保证任意旧树及任务身份无损导入，不启动转换。临时整库还原不等于灾备。
- **指定模型**：[独立 Host 模型实测](10-m3-evidence.md#独立-host-模型实测)已验证 `DS/deepseek-flash` 单轮；后续[完整进程组重开双轮](10-m3-evidence.md#桌面双轮与进程池)验证同一历史恢复、重提及续问。仅限隔离 Debug，不是生产默认入口。
- **共享文本 RPC**：`7596ab6` 阶段提交之后，受信普通 RPC 通过[多轮、撤权和重开联测](10-m3-evidence.md#多轮-rpc-复验)。这一轮使用本地服务，不把上次 DS 单轮计为付费多轮。
- **受管文件工具**：`3c4a868` 后完成[受信项目读后新建、CLI 及 Batch 产物回归](10-m3-evidence.md#受管项目读写与批次产物)。普通项目由宿主预选单个输出；[专属 Batch](10-m3-evidence.md#批次多产物)支持 1–8 个有序文本目标。模型仅提供内容，不支持覆盖和任意路径。该轮未更新此前 Windows 测试包。
- **受管批次与历史**：[静态 Skill、失败后继续与授权尾页](10-m3-evidence.md#受管批次与历史首屏)已接到专属 Batch、Desktop 预览和移动镜像首屏。专属任务可另行逐项授权[同一目录下 1–8 个只读源文件](10-m3-evidence.md#批次多份源材料)，并可按槽[创建与回收独占进程](10-m3-evidence.md#批次进程回收)。只覆盖单个已物化 Skill；尾页不等于在线稀疏历史或完整交互 Profile。
- **长对话**：[多轮上下文与长回复](10-m3-evidence.md#模型上下文与长回复)和[单条长输入与队列](10-m3-evidence.md#单条长输入与队列)已在真实子进程和本地回环验证。单条 prompt 信封上限 1 MiB，待发队列预算 3 MiB，不是附件或无限历史放行。
- **原插件**：[独立 Host 和原插件](10-m3-evidence.md#独立-host-和原插件)已覆盖预绑定 Remotion 作业的批准、拒绝、在途重订、Host 失联与撤权，不代表完整插件 Profile 或真实媒体服务。
- **受管历史**：[项目全文检索](10-m3-evidence.md#受管项目全文检索)按原授权读取；[完整历史导出](10-m3-evidence.md#完整历史导出)验证到交付 HTML 内容，未实测原生保存。[移动连续回看](10-m3-evidence.md#移动连续回看)验证活动和离线普通文本最近三页；首开仍需完整视图。
- **IM**：[附件桥与收据](10-m3-evidence.md#im-附件桥与收据)、[网关连接换代](10-m3-evidence.md#im-网关连接换代)与[桌面侧车换代](10-m3-evidence.md#桌面-im-侧车换代)分别核对丢回执和单轮防重、真实 CLI 交付及恢复、重启与渠道绑定。普通文本 Worker 不开放附件；固定附件需另行授权，不等同于生产 IM 已切换。
- **Windows**：`e265763c` [新协议测试制品](10-m3-evidence.md#windows-新协议制品复验)已验证长输入、强退后原键重提、冷重开、队列与包内网关。另完成 [tengen2 本机共存验收](10-m3-evidence.md#tengen2-本机共存验收)，覆盖独立 MSI 安装、升级、旧进程交锁、回退和卸载，未测试正式 Inno 自动更新。
- **场景化单轮策略**：[授权决策](../../adr/durable-turn-authorization.md)及[真实进程复验](10-m3-evidence.md#单轮授权与手机主动发起)。显式受信装配支持 Scheduler 在沙盒基线会话独立执行固定模型、预选文件；手机对另行授权的文本会话可主动发送、经桌面审批后重连续问。历史刷新不重复复制未变前缀，退休清除正文。未切换生产入口。
- **交互 Skill**：[单轮材料](10-m3-evidence.md#交互-skill-单轮材料)在显式授权的桌面会话中按结构化引用加载。另行预授权的[提交 Hook](10-m3-evidence.md#交互提交-hook)在首帧前由 Host 执行一次，阻断或失败不请求模型。未接入日常会话、通用 Hook、完整工具披露或后台任务。
- **[Turn-scoped disclosure](10-m3-evidence.md#turn-scoped-disclosure)**: search and structured Skill hints load preselected file schemas only. Approval remains separate. This does not cover the full plugin or MCP catalog.
- **[受管文件工具 Hook](10-m3-evidence.md#受管文件工具-hook)**：原拦截器已接入受信文件能力；改参后仍需审批，后置阻断不回滚文件，停止不再发起模型请求。
- **[手机草稿重试](10-m3-evidence.md#手机草稿重试)**：已有受管文本会话原键重提只认领一次，桌面真实进程与模拟链路已通过。两端原生测试待相应工具链复验。
- **[手机单轮文件审批](10-m3-evidence.md#手机单轮文件审批)**：受信项目可将本轮预选文件的裁决同时交给桌面与指定手机；先到的有效决定生效。普通配对、其他设备和重连后的旧答复不获授权。
- **[本机知识文本加工](10-m3-evidence.md#本机知识文本加工)**：手动整理、失败重试和轮询可经独立 Host / Worker 产页，写页后强退再扫描不重复加工。共存版另行确认后可从原知识库[回看加工记录](10-m3-evidence.md#知识加工记录回看)，不包含非文本提取。
- **[共存版项目窗口](10-m3-evidence.md#共存版项目窗口)**：`tengen2` 可通过显式选择把一个已登记本机项目接到共享运行时，原窗口可新建、排队、停止和重开工作模式文本会话。原生对话框用替身验证，未切换正式版。
- **[共存版本机 MCP](10-m3-evidence.md#共存版本机-mcp)**：同一项目窗口可另选一个本机 HTTP 工具，逐次确认参数；审批前取消后可核对收据继续，派发后未决不重试。
- **[共存版自动化](10-m3-evidence.md#共存版自动化)**：原任务入口支持手动确认、同会话续跑与另行授权的定时文本任务；修改或退出后需重新确认。已修复间隔任务保存失败。
- **[共存版批量项目](10-m3-evidence.md#共存版批量项目)**：原批量服务按槽创建独占进程，支持逐项批准文本读写、停止、重新确认后继续和原查看器只读回看。未开放任意工具或文件类型。
- **[受管 IM 附件](10-m3-evidence.md#受管-im-附件交付)**：受信 IM 嵌入者可逐次批准固定文本附件；丢回执保留未决，原键不重发。原网关生产启动仍用 Kernel。
- **[共存版原插件入口](10-m3-evidence.md#共存版内容画布查询)**：项目会话可逐次批准内容画布摘要查询。插件版本或激活代次不符不改调其他处理器。不是通用插件放行。
- **[大历史分段重开](10-m3-evidence.md#大历史分段重开)**：跨进程重开约 1890 万码元的合成历史，支持完整读取、尾页和后续增量。模型上下文限制独立生效。
- **[共存版远程项目](10-m3-evidence.md#共存版远程项目)**：已登记的 SSH 或 WSL 项目可逐次审批顶层清单查询；断线未取得结果不自动重试，换代后可从本机原记录续问。

## 进度与决策管理

| 里程碑 | 当前状态 | 谁提供什么证据 | 不通过时 |
| --- | --- | --- | --- |
| M0：S0 | 已验证 | `3a55e2d`，Pi 1.10.0 + `ebbd514a` 补丁：[73 项定向验证、独立复审、跨包回归与 Electron 隔离实验](09-baseline-evidence.md) | 仅证明可行性；排他、压缩中途崩溃、产品接线与正式制品仍待验证。保留原 Kernel 默认路由 |
| M1：S1–S2 | 已验证 | [S1 进程内宿主](02-host-core.md#s1-整体验收)：`fb38521`、`b548cd1`、`c771bb6`，28 文件 360 通过、10 平台跳过。**[S2 隔离验收](03-durable-backend.md#s2-隔离验收记录)**：`6e6081e`，Windows、Node 24.24.0、pnpm 12.29.0，Pi 1.10.0 + `ebbd514a`。RuntimeHost → 模型 → 受管读取 → 模型 → 关闭重开；单队列、争写与交接、存储失败、断连重提。定向 7 文件 72 项通过；两路独立复审、分支回归、CLI 合同与安装包验证通过 | 停止隔离入口、关闭调度并保留原库；代码对照 `e68d8be`，不向 Kernel 转交 Pi 库。未验证真实 Provider、跨平台制品、全部插件和崩溃后未决外部效果的接管。未迁移真实数据，不切换默认路由 |
| M2：S3–S4 | 已验证 | `f352203`、`c1af2fd`，[隔离验收与复验命令](#m2-隔离验证与停止点)：[产品兼容](04-product-compatibility.md)、[协议与恢复](05-operation-protocol.md)。单 Inbox 提交、后台子任务、原插件与跨进程重开通过 | 仅限隔离装配；不承诺任意外部效果可重放。失去证据时停止准入、保留原库与收据 |
| M3：S5–S6 | 已验证（仅本轮收敛范围；完整验收暂缓） | [四项工程结论](#2026-12-24-工程结论)、[验收边界](#本次验收范围)和[未满足项](10-m3-evidence.md#未满足项与回退) | 停止显式分配，按原格式保留历史、库、相邻文件、预留和收据；不改默认路由，不启动 S7 |
| M4：S7 | 进行中（M4-A 产品接入、M4-B 隔离停发、M4-C 历史共存） | `9b4d26be` 起，Pi 1.10.0，[产品装配与证据](11-m4.md)，含 `1130a48e` 后台命令、`9d492a6b` 在线预览、`85b123e1` [本机停发](11-m4.md#m4-b-本机项目停发与恢复)、`8bc8fb20` [历史共存与消费者盘点](11-m4.md#m4-c-混合目录与旧执行器依赖)、`98591872` [CLI 停发](11-m4.md#m4-b-受信-cli-进程组停发)、`bda60df3` [便携历史重开](11-m4.md#m4-c-便携历史重开)、`23937e24` [本机摘录续接](11-m4.md#m4-c-本机摘录续接)、`9007a640` [逐轮工具按需加载](11-m4.md#m4-a-逐轮工具按需加载)、`12a6a03c` [恢复诊断](11-m4.md#m4-b-本机恢复诊断)、`f5e0f247` [异常目录只读预览](11-m4.md#m4-b-异常目录只读预览)、`18ba5dc0` [命令项目分叉](11-m4.md#m4-a-命令项目分叉)、`a3d0c589` [待核实操作](11-m4.md#m4-b-恢复失败后的待核实操作)、`555b91b6` [同服务推理备选](11-m4.md#m4-a-同服务推理备选)、`f961fa6f` [打包进程与目录测量](11-m4.md#m4-b-打包进程与目录测量)、`ecf427ac` [只读入口](11-m4.md#m4-b-只读入口)、`438b62ee` [目标会话预览](11-m4.md#m4-a-目标会话预览)、`66475b19` [旧路径使用](11-m4.md#m4-c-旧路径使用)、`4504b40a` [审阅分叉](11-m4.md#m4-a-审阅分叉)、`43c5fd9c` [查看器查权](11-m4.md#m4-b-查看器查权)、`7e3bd2e7` [插件指令块](11-m4.md#m4-a-插件指令块)、`05e0177c` [CLI 运行中停发](11-m4.md#m4-b-cli-运行中停发)、`028e097e` [本机运行中停发](11-m4.md#m4-b-本机运行中停发)、`8435cc76` [目录存量](11-m4.md#m4-c-目录存量)、`8443a380` [本机中断核账](11-m4.md#m4-b-本机中断核账)、`9be88c42` [旧源版本与查权](11-m4.md#m4-c-旧源版本与查权)、[旧源改名](11-m4.md#m4-c-旧源改名)；未达默认切换门槛 | 可按隔离项目或受信 CLI 进程组停止新建，保留原格式、版本配套的读取器、库和收据。未切换生产、未转换旧历史、未退役旧执行器 |

`0064cee4`、`c384d94b` 后的分离基线见 [受信入口与随包插件](11-m4.md#m4-a-受信入口与随包插件)、[多会话改树与冷启动](11-m4.md#m4-b-多会话改树与冷启动)及 [Team 协调账本](11-m4.md#m4-c-team-协调账本)。原项目的工程证据不自动成为新产品的验收结论。

里程碑状态只在本页更新：`待实施 → 进行中 → 已验证` 或 `阻断`。每次更新附提交、依赖版本、测试报告、已知缺口与回退点；长报告独立放置。上游 API、存储和插件风险先由 M0/M1 实测，再按工作包估时，不把早期内核估算当作多进程交付承诺。

**完成标准**：三个目标均在生产宿主可验证；旧会话有可用路径，目标版本的内置插件正常工作；每份执行事实只有一个写者；停止、权限和错误语义不降级；已完成的外部操作不会因自动重试被重复发起。只跑通 Pi 对话、仅拆出包或只把 UI 放到独立进程均不算完成。
